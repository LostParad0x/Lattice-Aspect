import { fixtureSetup } from './codex-inventory.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AGY_HELP } from '../../../__tests__/fixtures/cli-help.js';
import { NEBULA_DENY, type AntigravityPaths } from '../../../agents/managed/antigravity-settings.js';
import { runtimeJobs } from '../../../agents/managed/runtime-job.js';
import {
  resolveRustBrokerBinaryPath,
  RustWin32BrokerClient,
} from '../../../process/host.js';
import type { ProviderTurnEvent, ProviderTurnSink } from '../contract.js';
import {
  AcpDriver,
  AntigravityPerTurnDriver,
  buildAgyHelpChecks,
  buildGrokHelpChecks,
  CodexV3Driver,
  isProviderBrokerEnabled,
  NATIVE_PROVIDER_BROKER_SWITCH,
  ProviderBrokerJobs,
  ProviderV3Facade,
  registerDefaultV3Drivers,
  resolveProviderRuntimeJobs,
  shutdownDefaultProviderBroker,
  type AgyPerTurnHelpProbe,
  type GrokHelpProbe,
  type ProviderBrokerFallbackEvent,
  type ProviderBrokerProtocolClient,
  type ProviderBrokerRouteEvent,
} from '../index.js';

const IS_WIN32 = process.platform === 'win32';
const HAS_RUST_BROKER = IS_WIN32 && Boolean(resolveRustBrokerBinaryPath());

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

const PASSING_AGY_HELP_PROBE: AgyPerTurnHelpProbe = {
  probeHelp: async () => ({
    version: '1.5.0',
    checks: buildAgyHelpChecks('1.5.0', AGY_HELP),
  }),
};

/** Stand-in ACP JSON-RPC stdio server script (works for both Grok and Hermes dialects). */
const ACP_STANDIN_SCRIPT = `
const readline = require('node:readline');
const agentName = process.env.AOS_ACP_AGENT_NAME || 'grok';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnSeq = 0;
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: agentName }, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    const modeId = agentName === 'hermes-agent' ? 'default' : 'plan';
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: agentName + '-standin-sess-1', modes: { currentModeId: modeId, availableModes: [{ id: 'plan' }, { id: 'default' }] } } });
  } else if (msg.method === 'session/prompt') {
    turnSeq += 1;
    const text = String(msg.params?.prompt?.[0]?.text ?? '');
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params?.sessionId ?? agentName + '-standin-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_BROKER_OK:' + turnSeq + ':' + text } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

/** Stand-in Codex \`app-server --listen stdio://\` JSON-RPC 2.0 script. */
const CODEX_STANDIN_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnSeq = 0;
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-app-server/0.167.0 (Windows)' } });
  } else if (msg.method === 'config/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { config: { mcp_servers: {} } } });
  } else if (msg.method === 'model/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ model: 'gpt-5.4', id: 'gpt-5.4' }] } });
  } else if (msg.method === 'skills/list' || msg.method === 'hooks/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ cwd: msg.params.cwds[0], skills: [], hooks: [], errors: [], warnings: [] }] } });
  } else if (msg.method === 'plugin/installed') {
    send({ jsonrpc: '2.0', id: msg.id, result: { marketplaces: [], marketplaceLoadErrors: [] } });
  } else if (msg.method === 'app/installed') {
    send({ jsonrpc: '2.0', id: msg.id, result: { apps: [] } });
  } else if (msg.method === 'experimentalFeature/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ name: 'multi_agent', enabled: false }] } });
  } else if (msg.method === 'mcpServerStatus/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { data: [], nextCursor: null } });
  } else if (msg.method === 'thread/name/set' || msg.method === 'thread/unsubscribe') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
  } else if (msg.method === 'thread/start' && msg.params?.historyMode) {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'source-' + msg.id, historyMode: 'paginated', ephemeral: false } } });
  } else if (msg.method === 'thread/start' || msg.method === 'thread/fork') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        thread: { id: 'codex-standin-thread-1', historyMode: 'paginated', ephemeral: false, attachedToThreadId: msg.params?.threadId, forkedFromId: msg.params?.threadId },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false },
        model: msg.params?.model ?? 'gpt-5.4',
        modelProvider: msg.params?.modelProvider ?? 'openai',
      },
    });
  } else if (msg.method === 'turn/start') {
    turnSeq += 1;
    const threadId = msg.params?.threadId ?? 'codex-standin-thread-1';
    const turnId = 'codex-standin-turn-' + turnSeq;
    const text = String(msg.params?.input?.[0]?.text ?? '');
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    send({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId, turnId, itemId: 'item-' + turnId, delta: 'CODEX_BROKER_OK:' + turnSeq + ':' + text },
    });
    send({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed' } },
    });
  }
});
`;

/** Stand-in per-turn `agy` CLI script (`--output-format=stream-json --input-format=stream-json`). */
const AGY_STANDIN_SCRIPT = `
const out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
const id = 'c0ffee11-2222-4333-8444-555566667777';
out({
  event: 'init',
  conversation_id: id,
  init: {
    cwd: process.cwd(),
    tools: ['view_file', 'write_to_file'],
    permission_mode: 'request-review',
  },
});
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  if (!input.trim()) return;
  const parsed = JSON.parse(input.trim());
  const promptText = String(parsed?.message?.content?.[0]?.text ?? '');
  out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: 'AGY_BROKER_OK:' + promptText } });
  out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'AGY_BROKER_OK:' + promptText, usage: { input_tokens: 4, output_tokens: 4 } } });
});
`;

function collectSink(): { readonly sink: ProviderTurnSink; readonly events: ProviderTurnEvent[]; readonly text: () => string } {
  const events: ProviderTurnEvent[] = [];
  return {
    events,
    sink: { emit: (e) => { events.push(e); } },
    text: () => events
      .filter((e): e is Extract<ProviderTurnEvent, { kind: 'text' }> => e.kind === 'text')
      .map((e) => e.text)
      .join(''),
  };
}

describe('Track 3: Provider V3 drivers behind Rust Win32 broker protocol (LATTICE_NATIVE_PROVIDER_BROKER)', () => {
  const tempDirs: string[] = [];
  const brokersToClose: RustWin32BrokerClient[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];
  const savedBrokerEnv = process.env[NATIVE_PROVIDER_BROKER_SWITCH];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function writeStandInFixtures(root: string) {
    const acpScript = path.join(root, 'acp-standin.cjs');
    const codexScript = path.join(root, 'codex-standin.cjs');
    const agyScript = path.join(root, 'agy-standin.cjs');
    fs.writeFileSync(acpScript, ACP_STANDIN_SCRIPT, 'utf8');
    fs.writeFileSync(codexScript, CODEX_STANDIN_SCRIPT, 'utf8');
    fs.writeFileSync(agyScript, AGY_STANDIN_SCRIPT, 'utf8');

    const agyHome = path.join(root, 'agy-home');
    const agyPaths: AntigravityPaths = {
      settings: path.join(agyHome, '.gemini', 'antigravity-cli', 'settings.json'),
      customization: path.join(agyHome, '.gemini', 'config'),
    };
    fs.mkdirSync(path.dirname(agyPaths.settings), { recursive: true });
    fs.mkdirSync(agyPaths.customization, { recursive: true });
    fs.writeFileSync(
      agyPaths.settings,
      JSON.stringify({ colorScheme: 'dark', permissions: { allow: ['command(git)'], deny: [...NEBULA_DENY] } }, null, 2),
      'utf8',
    );

    const workDir = path.join(root, 'repo');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    return {
      workDir,
      dataDir,
      acpBin: { path: process.execPath, prefixArgs: [acpScript], needsShell: false },
      codexBin: { path: process.execPath, prefixArgs: [codexScript], needsShell: false },
      agyBin: { path: process.execPath, prefixArgs: [agyScript], needsShell: false },
      agyPaths,
    };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedBrokerEnv === undefined) {
      delete process.env[NATIVE_PROVIDER_BROKER_SWITCH];
    } else {
      process.env[NATIVE_PROVIDER_BROKER_SWITCH] = savedBrokerEnv;
    }
    while (cleanups.length > 0) {
      await Promise.resolve(cleanups.pop()?.()).catch(() => undefined);
    }
    while (brokersToClose.length > 0) {
      const b = brokersToClose.pop();
      await b?.shutdown().catch(() => undefined);
    }
    await shutdownDefaultProviderBroker();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  afterAll(async () => {
    await shutdownDefaultProviderBroker();
  });

  describe('Switch defaults and OFF-path byte-for-byte invariant', () => {
    it('defaults LATTICE_NATIVE_PROVIDER_BROKER to true in v2 only when processHost is on, false in v1, honoring explicit overrides', () => {
      expect(isProviderBrokerEnabled({})).toBe(false);
      expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
      expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_HOSTS: 'on' })).toBe(false);
      expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
      expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'on' })).toBe(true);
      expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'off' })).toBe(false);
      expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_PROCESS_HOST: 'off' })).toBe(false);
      expect(isProviderBrokerEnabled({
        LATTICE_INSTALL_CHANNEL: 'v2',
        LATTICE_NATIVE_HOSTS: 'off',
        [NATIVE_PROVIDER_BROKER_SWITCH]: 'on',
      })).toBe(true);
      expect(isProviderBrokerEnabled({
        LATTICE_INSTALL_CHANNEL: 'v2',
        LATTICE_NATIVE_PROCESS_HOST: 'off',
        [NATIVE_PROVIDER_BROKER_SWITCH]: 'on',
      })).toBe(true);
      expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', [NATIVE_PROVIDER_BROKER_SWITCH]: 'off' })).toBe(false);
      expect(isProviderBrokerEnabled({ [NATIVE_PROVIDER_BROKER_SWITCH]: 'off' })).toBe(false);
      expect(isProviderBrokerEnabled({ [NATIVE_PROVIDER_BROKER_SWITCH]: '0' })).toBe(false);
      expect(isProviderBrokerEnabled({ [NATIVE_PROVIDER_BROKER_SWITCH]: 'false' })).toBe(false);
      expect(isProviderBrokerEnabled({ [NATIVE_PROVIDER_BROKER_SWITCH]: 'on' })).toBe(true);
      expect(isProviderBrokerEnabled({ [NATIVE_PROVIDER_BROKER_SWITCH]: '1' })).toBe(true);
      expect(isProviderBrokerEnabled({ [NATIVE_PROVIDER_BROKER_SWITCH]: 'true' })).toBe(true);
    });

    it('returns the exact singleton runtimeJobs reference when OFF (zero wrapper, zero behavioral change)', () => {
      const canaryBroker = {
        health: () => ({ backend: 'rust-broker-5b' as const, ready: true }),
      } as unknown as ProviderBrokerProtocolClient;

      expect(resolveProviderRuntimeJobs({ env: {} })).toBe(runtimeJobs);
      expect(resolveProviderRuntimeJobs({ env: { LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_HOSTS: 'on' } })).toBe(runtimeJobs);
      expect(resolveProviderRuntimeJobs({ env: { LATTICE_INSTALL_CHANNEL: 'v2', [NATIVE_PROVIDER_BROKER_SWITCH]: 'off' } })).toBe(runtimeJobs);
      expect(resolveProviderRuntimeJobs({ enabled: false, broker: canaryBroker })).toBe(runtimeJobs);
      expect(resolveProviderRuntimeJobs({ enabled: true, broker: canaryBroker })).toBeInstanceOf(ProviderBrokerJobs);
    });

    it('enforces S2 ownership isolation: Rust-owned key cleanup never misroutes to PowerShell fallback when broker disconnects', async () => {
      let brokerPresent = true;
      const fakeRust: ProviderBrokerProtocolClient = {
        health: () => ({ backend: 'rust-broker-5b', ready: true, serviceVerified: true }),
        ensureStarted: async () => undefined,
        startRuntimeStreamed: async () => ({
          result: 'started',
          identity: { pid: 99999, createdAtNs: '123456789', executablePath: 'C:\\standin\\tool.exe' },
        }),
        ownRuntime: async () => ({
          result: 'attached',
          identity: { pid: 99999, createdAtNs: '123456789', executablePath: 'C:\\standin\\tool.exe' },
          adopted: 0,
          missed: 0,
        }),
        terminateRuntime: async () => ({ result: 'ended' }),
        exitOfRuntime: async () => ({ result: 'running' }),
        adopt: async () => ({ adopted: 0, missed: 0 }),
        adoptMembers: async () => ({ adopted: 0, missed: 0 }),
        members: async () => ({ attached: true, runtimeAlive: true, members: [] }),
        endMember: async () => 'gone',
        terminateTree: async () => ({ result: 'ended', remaining: 0 }),
        detach: async () => true,
        inspectPid: async () => ({ state: 'same' }),
        isAttached: () => true,
        startedAs: () => ({ pid: 99999, createdAtNs: '123456789', executablePath: 'C:\\standin\\tool.exe' }),
        offExit: () => undefined,
      };
      const fbEndJob = vi.fn(async () => ({ result: 'ended' as const, remaining: 0 }));
      const fbDetach = vi.fn();
      const fakeFallback = {
        endJob: fbEndJob,
        detach: fbDetach,
        force: vi.fn(),
        isForced: vi.fn(() => false),
        heldFor: vi.fn(() => []),
        claimHeld: vi.fn(() => []),
        releaseHeld: vi.fn(),
      } as unknown as typeof runtimeJobs;

      const jobs = new ProviderBrokerJobs({
        getBroker: () => (brokerPresent ? fakeRust : undefined),
        fallback: fakeFallback,
      });

      const owned = await jobs.own('s2-key', 99999, 'C:\\standin\\tool.exe');
      expect(owned).toEqual({ pid: 99999, createdAt: '123456789', executable: 'C:\\standin\\tool.exe' });
      expect(jobs.ownerOf('s2-key')).toBe('rust');

      // Broker disconnects mid-flight: endJob MUST refuse and NEVER misroute to PowerShell fallback!
      brokerPresent = false;
      expect(await jobs.endJob('s2-key', { adopt: true })).toEqual({ result: 'refused' });
      expect(jobs.ownerOf('s2-key')).toBe('rust');
      expect(fbEndJob).not.toHaveBeenCalled();

      jobs.detach('s2-key');
      expect(fbDetach).not.toHaveBeenCalled();
    });
  });

  describe.skipIf(!HAS_RUST_BROKER)('Real Win32 stand-in proof for all three drivers (OFF / ON via Rust broker / ON fallback)', () => {
    it('(a) Switch OFF executes today’s exact PowerShell job path across acp-driver, codex-pool, and antigravity-perturn-driver', async () => {
      delete process.env[NATIVE_PROVIDER_BROKER_SWITCH];
      const root = mkTemp('lattice-t3-off-');
      const fx = writeStandInFixtures(root);

      const brokerRouteEvents: ProviderBrokerRouteEvent[] = [];
      const fallbackEvents: ProviderBrokerFallbackEvent[] = [];
      const canaryBroker = {
        health: () => ({ backend: 'rust-broker-5b' as const, ready: true }),
        ensureStarted: vi.fn(async () => { throw new Error('Rust broker must NOT be touched when switch is OFF'); }),
        startRuntimeStreamed: vi.fn(async () => { throw new Error('Rust broker must NOT be touched when switch is OFF'); }),
        ownRuntime: vi.fn(async () => { throw new Error('Rust broker must NOT be touched when switch is OFF'); }),
      } as unknown as ProviderBrokerProtocolClient;

      const startRuntimeSpy = vi.spyOn(runtimeJobs, 'startRuntime');
      const ownSpy = vi.spyOn(runtimeJobs, 'own');

      const brokerOpts = {
        broker: canaryBroker,
        onBrokerRoute: (e: ProviderBrokerRouteEvent) => brokerRouteEvents.push(e),
        onFallback: (e: ProviderBrokerFallbackEvent) => fallbackEvents.push(e),
      };

      // 1. acp-driver.ts:328 (createStdioAcpTransport via AcpDriver)
      const acpDriver = new AcpDriver({
        dialect: 'grok',
        bin: fx.acpBin,
        dataDir: fx.dataDir,
        grokHelpProbe: PASSING_GROK_HELP_PROBE,
        providerBroker: brokerOpts,
      });
      const acpSession = await acpDriver.openSession({
        sessionId: 't3-off-acp',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      cleanups.push(() => acpSession.close());
      const acpSink = collectSink();
      const acpRes = await acpSession.dispatchTurn({ operationId: 'op-acp-off', text: 'hello-off' }, acpSink.sink);
      expect(acpRes.state).toBe('finished');
      expect(acpSink.text()).toContain('ACP_BROKER_OK:1:hello-off');
      await acpSession.close();

      // 2. codex-pool.ts:219 (createStdioCodexConnection via CodexV3Driver -> CodexServerPool)
      const codexDriver = new CodexV3Driver({
        confinedSetup: fixtureSetup, binary: fx.codexBin,
        schemaValidator: async () => ({ version: '0.160.0', gaps: [] }),
        providerBroker: brokerOpts,
      });
      const codexSession = await codexDriver.openSession({
        sessionId: 't3-off-codex',
        provider: 'codex',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
      });
      cleanups.push(async () => { await codexSession.close(); await codexDriver.pool.disposeAll(); });
      const codexSink = collectSink();
      const codexRes = await codexSession.dispatchTurn({ operationId: 'op-codex-off', text: 'hello-off' }, codexSink.sink);
      expect(codexRes.state).toBe('finished');
      expect(codexSink.text()).toContain('CODEX_BROKER_OK:1:hello-off');
      await codexSession.close();
      await codexDriver.pool.disposeAll();

      // 3. antigravity-perturn-driver.ts:403 (createStdioAgyProcess via AntigravityPerTurnDriver)
      const agyDriver = new AntigravityPerTurnDriver({
        bin: fx.agyBin,
        paths: fx.agyPaths,
        helpProbe: PASSING_AGY_HELP_PROBE,
        verifyRestrictedRules: () => ({ ok: true }),
        providerBroker: brokerOpts,
      });
      const agySession = await agyDriver.openSession({
        sessionId: 't3-off-agy',
        provider: 'antigravity',
        visibility: 'durable',
        confinement: 'project-restricted',
        cwd: fx.workDir,
        config: { model: 'gemini-standin', policy: 'review', access: 'restricted', trustRuntime: false },
      });
      const agySink = collectSink();
      const agyRes = await agySession.dispatchTurn({ operationId: 'op-agy-off', text: 'hello-off' }, agySink.sink);
      expect(agyRes.state).toBe('finished');
      expect(agySink.text()).toContain('AGY_BROKER_OK:hello-off');
      await agySession.close();

      // Verify exact PowerShell runtimeJobs path ran for all 3 and Rust broker received ZERO calls.
      expect(startRuntimeSpy.mock.calls.length + ownSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(startRuntimeSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(brokerRouteEvents).toEqual([]);
      expect(fallbackEvents).toEqual([]);
      expect(canaryBroker.ensureStarted).not.toHaveBeenCalled();
      expect(canaryBroker.startRuntimeStreamed).not.toHaveBeenCalled();
      expect(canaryBroker.ownRuntime).not.toHaveBeenCalled();
    }, 60_000);

    it('(b) Switch ON routes all three drivers through the live Rust Win32 broker protocol (via ProviderV3Facade + LATTICE_NATIVE_PROVIDER_BROKER=on)', async () => {
      process.env[NATIVE_PROVIDER_BROKER_SWITCH] = 'on';
      const root = mkTemp('lattice-t3-on-');
      const fx = writeStandInFixtures(root);

      const rustBroker = new RustWin32BrokerClient();
      brokersToClose.push(rustBroker);
      await rustBroker.ensureStarted();
      expect(rustBroker.health().backend).toBe('rust-broker-5b');
      expect(rustBroker.health().serviceVerified).toBe(true);

      const brokerRouteEvents: ProviderBrokerRouteEvent[] = [];
      const fallbackEvents: ProviderBrokerFallbackEvent[] = [];
      const startRuntimeSpy = vi.spyOn(runtimeJobs, 'startRuntime');
      const ownSpy = vi.spyOn(runtimeJobs, 'own');
      const brokerSpawnSpy = vi.spyOn(rustBroker, 'startRuntimeStreamed');
      const brokerOwnSpy = vi.spyOn(rustBroker, 'ownRuntime');

      // Drive through the real app path: ProviderV3Facade + registerDefaultV3Drivers (env switch ON, no explicit enabled override!).
      const facade = new ProviderV3Facade({ dataDir: fx.dataDir });
      const { drivers } = registerDefaultV3Drivers(facade, {
        dataDir: fx.dataDir,
        providerBroker: {
          broker: () => rustBroker,
          onBrokerRoute: (e) => brokerRouteEvents.push(e),
          onFallback: (e) => fallbackEvents.push(e),
        },
        grok: {
          bin: fx.acpBin,
          grokHelpProbe: PASSING_GROK_HELP_PROBE,
        },
        localHermes: {
          bin: fx.acpBin,
          env: { ...process.env, AOS_ACP_AGENT_NAME: 'hermes-agent' },
        },
        codex: {
          confinedSetup: fixtureSetup, binary: fx.codexBin,
          schemaValidator: async () => ({ version: '0.160.0', gaps: [] }),
        },
        antigravityPerTurn: {
          bin: fx.agyBin,
          paths: fx.agyPaths,
          helpProbe: PASSING_AGY_HELP_PROBE,
          verifyRestrictedRules: () => ({ ok: true }),
        },
      });

      // 1a. acp-driver.ts:328 (`grok` -> Rust broker `op: 'spawn'` via StartedChild)
      const grokSess = await drivers.grok.openSession({
        sessionId: 't3-on-acp-grok',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      cleanups.push(() => grokSess.close());
      const grokSink = collectSink();
      const grokRes = await grokSess.dispatchTurn({ operationId: 'op-grok-on', text: 'hello-rust' }, grokSink.sink);
      expect(grokRes.state).toBe('finished');
      expect(grokSink.text()).toContain('ACP_BROKER_OK:1:hello-rust');
      await grokSess.close();

      // 1b. acp-driver.ts:328 (`local-hermes` -> Node spawn + Rust broker `op: 'own'`)
      const hermesSess = await drivers.localHermes.openSession({
        sessionId: 't3-on-acp-hermes',
        provider: 'local',
        localBackend: 'hermes',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'hermes:default', policy: 'review', trustRuntime: false },
      });
      cleanups.push(() => hermesSess.close());
      const hermesSink = collectSink();
      const hermesRes = await hermesSess.dispatchTurn({ operationId: 'op-hermes-on', text: 'hello-own' }, hermesSink.sink);
      expect(hermesRes.state).toBe('finished');
      expect(hermesSink.text()).toContain('ACP_BROKER_OK:1:hello-own');
      await hermesSess.close();

      // 2. codex-pool.ts:219 (`codex` -> Rust broker `op: 'spawn'` via CodexServerPool)
      const codexSess = await drivers.codex.openSession({
        sessionId: 't3-on-codex',
        provider: 'codex',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
      });
      cleanups.push(async () => { await codexSess.close(); await drivers.codex.pool.disposeAll(); });
      const codexSink = collectSink();
      const codexRes = await codexSess.dispatchTurn({ operationId: 'op-codex-on', text: 'hello-rust' }, codexSink.sink);
      expect(codexRes.state).toBe('finished');
      expect(codexSink.text()).toContain('CODEX_BROKER_OK:1:hello-rust');
      await codexSess.close();
      await drivers.codex.pool.disposeAll();

      // 3. antigravity-perturn-driver.ts:403 (`antigravity` restricted -> delegates to AntigravityPerTurnDriver -> Rust broker `op: 'spawn'`)
      const agySess = await drivers.antigravity.openSession({
        sessionId: 't3-on-agy',
        provider: 'antigravity',
        visibility: 'durable',
        confinement: 'project-restricted',
        cwd: fx.workDir,
        config: { model: 'gemini-standin', policy: 'review', access: 'restricted', trustRuntime: false },
      });
      const agySink = collectSink();
      const agyRes = await agySess.dispatchTurn({ operationId: 'op-agy-on', text: 'hello-rust' }, agySink.sink);
      expect(agyRes.state).toBe('finished');
      expect(agySink.text()).toContain('AGY_BROKER_OK:hello-rust');
      await agySess.close();

      // Assert all 3 drivers routed strictly through the Rust Win32 broker protocol with ZERO PowerShell job fallback!
      expect(brokerSpawnSpy).toHaveBeenCalledTimes(3); // grok, codex, antigravity per-turn
      expect(brokerOwnSpy).toHaveBeenCalledTimes(1); // local-hermes (non-STARTER runtime attaches via `op: 'own'`)
      expect(brokerRouteEvents.filter((e) => e.op === 'spawn')).toHaveLength(3);
      expect(brokerRouteEvents.filter((e) => e.op === 'own')).toHaveLength(1);
      expect(fallbackEvents).toEqual([]);
      expect(startRuntimeSpy).not.toHaveBeenCalled();
      expect(ownSpy).not.toHaveBeenCalled();
    }, 60_000);

    it('(c) Switch ON falls back cleanly to PowerShell job helper across all three drivers when Rust broker is unavailable (missing binary & unverified service)', async () => {
      process.env[NATIVE_PROVIDER_BROKER_SWITCH] = 'on';
      const root = mkTemp('lattice-t3-fallback-');
      const fx = writeStandInFixtures(root);

      // Missing Rust broker binary triggers BrokerUnavailableError('ENOENT') on every attempt.
      const missingBroker = new RustWin32BrokerClient({
        binaryPath: path.join(root, 'definitely-missing-lattice-process-broker.exe'),
      });
      brokersToClose.push(missingBroker);

      const brokerRouteEvents: ProviderBrokerRouteEvent[] = [];
      const fallbackEvents: ProviderBrokerFallbackEvent[] = [];
      const startRuntimeSpy = vi.spyOn(runtimeJobs, 'startRuntime');

      const brokerOpts = {
        broker: () => missingBroker,
        onBrokerRoute: (e: ProviderBrokerRouteEvent) => brokerRouteEvents.push(e),
        onFallback: (e: ProviderBrokerFallbackEvent) => fallbackEvents.push(e),
      };

      // 1. acp-driver.ts:328 falls back to PowerShell runtimeJobs
      const acpDriver = new AcpDriver({
        dialect: 'grok',
        bin: fx.acpBin,
        dataDir: fx.dataDir,
        grokHelpProbe: PASSING_GROK_HELP_PROBE,
        providerBroker: brokerOpts,
      });
      const acpSess = await acpDriver.openSession({
        sessionId: 't3-fb-acp',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      cleanups.push(() => acpSess.close());
      const acpSink = collectSink();
      const acpRes = await acpSess.dispatchTurn({ operationId: 'op-acp-fb', text: 'hello-fallback' }, acpSink.sink);
      expect(acpRes.state).toBe('finished');
      expect(acpSink.text()).toContain('ACP_BROKER_OK:1:hello-fallback');
      await acpSess.close();

      // 2. codex-pool.ts:219 falls back to PowerShell runtimeJobs
      const codexDriver = new CodexV3Driver({
        confinedSetup: fixtureSetup, binary: fx.codexBin,
        schemaValidator: async () => ({ version: '0.160.0', gaps: [] }),
        providerBroker: brokerOpts,
      });
      const codexSess = await codexDriver.openSession({
        sessionId: 't3-fb-codex',
        provider: 'codex',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
      });
      cleanups.push(async () => { await codexSess.close(); await codexDriver.pool.disposeAll(); });
      const codexSink = collectSink();
      const codexRes = await codexSess.dispatchTurn({ operationId: 'op-codex-fb', text: 'hello-fallback' }, codexSink.sink);
      expect(codexRes.state).toBe('finished');
      expect(codexSink.text()).toContain('CODEX_BROKER_OK:1:hello-fallback');
      await codexSess.close();
      await codexDriver.pool.disposeAll();

      // 3. antigravity-perturn-driver.ts:403 falls back cleanly when serviceVerified === false (locked owner decision)
      const unverifiedBroker = new RustWin32BrokerClient({ simulateUnverifiedService: true });
      brokersToClose.push(unverifiedBroker);
      const unverifiedFallbacks: ProviderBrokerFallbackEvent[] = [];
      const agyDriver = new AntigravityPerTurnDriver({
        bin: fx.agyBin,
        paths: fx.agyPaths,
        helpProbe: PASSING_AGY_HELP_PROBE,
        verifyRestrictedRules: () => ({ ok: true }),
        providerBroker: {
          broker: () => unverifiedBroker,
          onBrokerRoute: (e) => brokerRouteEvents.push(e),
          onFallback: (e) => unverifiedFallbacks.push(e),
        },
      });
      const agySess = await agyDriver.openSession({
        sessionId: 't3-fb-agy',
        provider: 'antigravity',
        visibility: 'durable',
        confinement: 'project-restricted',
        cwd: fx.workDir,
        config: { model: 'gemini-standin', policy: 'review', access: 'restricted', trustRuntime: false },
      });
      const agySink = collectSink();
      const agyRes = await agySess.dispatchTurn({ operationId: 'op-agy-fb', text: 'hello-fallback' }, agySink.sink);
      expect(agyRes.state).toBe('finished');
      expect(agySink.text()).toContain('AGY_BROKER_OK:hello-fallback');
      await agySess.close();

      expect(brokerRouteEvents).toEqual([]);
      expect(fallbackEvents.filter((e) => e.op === 'spawn').length).toBeGreaterThanOrEqual(2);
      expect(fallbackEvents.some((e) => e.reason.includes('not found'))).toBe(true);
      expect(unverifiedFallbacks.some((e) => e.op === 'spawn' && e.reason.includes('serviceVerified === false'))).toBe(true);
      expect(startRuntimeSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    }, 60_000);

    it('(d) Switch ON via env var alone (zero injected broker options) uses the default lazy Rust broker across all three drivers with zero PowerShell calls', async () => {
      process.env[NATIVE_PROVIDER_BROKER_SWITCH] = 'on';
      const root = mkTemp('lattice-t3-env-only-');
      const fx = writeStandInFixtures(root);

      const startRuntimeSpy = vi.spyOn(runtimeJobs, 'startRuntime');
      const ownSpy = vi.spyOn(runtimeJobs, 'own');

      const facade = new ProviderV3Facade({ dataDir: fx.dataDir });
      const { drivers } = registerDefaultV3Drivers(facade, {
        dataDir: fx.dataDir,
        grok: { bin: fx.acpBin, grokHelpProbe: PASSING_GROK_HELP_PROBE },
        codex: { confinedSetup: fixtureSetup, binary: fx.codexBin, schemaValidator: async () => ({ version: '0.160.0', gaps: [] }) },
        antigravityPerTurn: {
          bin: fx.agyBin,
          paths: fx.agyPaths,
          helpProbe: PASSING_AGY_HELP_PROBE,
          verifyRestrictedRules: () => ({ ok: true }),
        },
      });

      const grokSess = await drivers.grok.openSession({
        sessionId: 't3-env-grok',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      cleanups.push(() => grokSess.close());
      const grokSink = collectSink();
      expect((await grokSess.dispatchTurn({ operationId: 'op-env-grok', text: 'env-only' }, grokSink.sink)).state).toBe('finished');
      expect(grokSink.text()).toContain('ACP_BROKER_OK:1:env-only');
      await grokSess.close();

      const codexSess = await drivers.codex.openSession({
        sessionId: 't3-env-codex',
        provider: 'codex',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
      });
      cleanups.push(async () => { await codexSess.close(); await drivers.codex.pool.disposeAll(); });
      const codexSink = collectSink();
      expect((await codexSess.dispatchTurn({ operationId: 'op-env-codex', text: 'env-only' }, codexSink.sink)).state).toBe('finished');
      expect(codexSink.text()).toContain('CODEX_BROKER_OK:1:env-only');
      await codexSess.close();
      await drivers.codex.pool.disposeAll();

      const agySess = await drivers.antigravity.openSession({
        sessionId: 't3-env-agy',
        provider: 'antigravity',
        visibility: 'durable',
        confinement: 'project-restricted',
        cwd: fx.workDir,
        config: { model: 'gemini-standin', policy: 'review', access: 'restricted', trustRuntime: false },
      });
      const agySink = collectSink();
      expect((await agySess.dispatchTurn({ operationId: 'op-env-agy', text: 'env-only' }, agySink.sink)).state).toBe('finished');
      expect(agySink.text()).toContain('AGY_BROKER_OK:env-only');
      await agySess.close();

      expect(startRuntimeSpy).not.toHaveBeenCalled();
      expect(ownSpy).not.toHaveBeenCalled();
    }, 60_000);
  });
});
