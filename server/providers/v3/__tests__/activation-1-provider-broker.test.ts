import { fixtureSetup } from './codex-inventory.js';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGY_HELP } from '../../../__tests__/fixtures/cli-help.js';
import { NEBULA_DENY, type AntigravityPaths } from '../../../agents/managed/antigravity-settings.js';
import { reapAbandonedHelpers, runtimeJobs } from '../../../agents/managed/runtime-job.js';
import { inspectWindowsProcess } from '../../../agents/managed/windows-process.js';
import { createContext, type AppContext } from '../../../app.js';
import { loadConfig } from '../../../config.js';
import { pageCookieName, readPageKey } from '../../../lib/page-key.js';
import {
  NATIVE_HOSTS_SWITCH,
  NATIVE_PROCESS_HOST_SWITCH,
  readNativeHostFlags,
} from '../../../native-hosts/flags.js';
import type { NativeHostsStatus } from '../../../native-hosts/manager.js';
import {
  resolveRustBrokerBinaryPath,
  RustWin32BrokerClient,
} from '../../../process/host.js';
import { unixNsToFiletimeTicks } from '../drivers/provider-broker.js';
import { startServer } from '../../../start.js';
import type { OwnedProcessIdentity } from '../../../../shared/unified.js';
import type { ProviderDriver } from '../contract.js';
import { createAcpDriver, createStdioAcpTransport } from '../drivers/acp-driver.js';
import {
  buildAgyHelpChecks,
  buildGrokHelpChecks,
  NATIVE_PROVIDER_BROKER_SWITCH,
  resolveProviderRuntimeJobs,
  shutdownDefaultProviderBroker,
  type AgyPerTurnHelpProbe,
  type GrokHelpProbe,
} from '../index.js';

const IS_WIN32 = process.platform === 'win32';
const BROKER_BINARY = IS_WIN32 ? resolveRustBrokerBinaryPath() : undefined;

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

/** Stand-in ACP JSON-RPC stdio server supporting grok, antigravity, and hermes dialects. */
const ACP_STANDIN_SCRIPT = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const agentName = process.env.AOS_ACP_AGENT_NAME || (process.argv.includes('acp') ? 'antigravity' : 'grok');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let turnSeq = 0;
let heldChildren = [];
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: agentName }, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    const modeId = agentName === 'antigravity' ? 'request-review' : agentName === 'hermes-agent' ? 'default' : 'plan';
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: agentName + '-act1-sess-1',
        modes: { currentModeId: modeId, availableModes: [{ id: 'request-review' }, { id: 'plan' }, { id: 'default' }] },
      },
    });
  } else if (msg.method === 'session/prompt') {
    turnSeq += 1;
    const sid = msg.params?.sessionId ?? agentName + '-act1-sess-1';
    const text = String(msg.params?.prompt?.[0]?.text ?? '');
    if (text.startsWith('DUMP_ENV')) {
      const payload = 'ENV_JSON:' + JSON.stringify(process.env);
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: payload } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.startsWith('HOLD_WITH_TREE:')) {
      const marker = text.slice('HOLD_WITH_TREE:'.length).trim();
      const childCode = [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });",
        "fs.writeFileSync(process.argv[1], JSON.stringify({ rootPid: Number(process.argv[2]), childPid: process.pid, grandchildPid: gc.pid }));",
        "setInterval(() => {}, 60000);",
      ].join(' ');
      const child = spawn(process.execPath, ['-e', childCode, marker, String(process.pid)], { stdio: 'ignore', windowsHide: true });
      heldChildren.push(child);
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TREE_STARTED:' + process.pid } } } });
      return; // stay open until forced stop
    }
    if (text.startsWith('HOLD_UNTIL_KILL:')) {
      const marker = text.slice('HOLD_UNTIL_KILL:'.length).trim();
      fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HOLDING:' + process.pid } } } });
      return; // stay open until killed or broker dies
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_ACT1_OK:' + agentName + ':' + process.pid + ':' + turnSeq + ':' + text } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

/** Stand-in Codex app-server JSON-RPC 2.0 script supporting concurrent threads, env dump, and turn/interrupt. */
const CODEX_STANDIN_SCRIPT = `
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let threadSeq = 0;
let turnSeq = 0;
const heldTurns = new Map();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-app-server/0.167.0 (Windows)' } });
  } else if (msg.method === 'config/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { config: { mcp_servers: {} } } });
  } else if (msg.method === 'account/read') {
    send({ jsonrpc: '2.0', id: msg.id, result: { requiresOpenaiAuth: true, account: { type: 'chatgpt', planType: 'pro' } } });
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
    threadSeq += 1;
    const tid = '01a09001-1111-7222-8333-' + String(threadSeq).padStart(12, '0');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        thread: { id: tid, historyMode: 'paginated', ephemeral: false, attachedToThreadId: msg.params?.threadId, forkedFromId: msg.params?.threadId },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false },
        model: msg.params?.model ?? 'gpt-5.4',
        modelProvider: msg.params?.modelProvider ?? 'openai',
      },
    });
  } else if (msg.method === 'turn/start') {
    turnSeq += 1;
    const threadId = msg.params?.threadId ?? '01a09001-1111-7222-8333-000000000001';
    const turnId = 'codex-act1-turn-' + turnSeq;
    const text = String(msg.params?.input?.[0]?.text ?? '');
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    if (text.startsWith('DUMP_ENV')) {
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'item-' + turnId, delta: 'ENV_JSON:' + JSON.stringify(process.env) } });
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      return;
    }
    if (text.startsWith('HOLD_TURN:')) {
      const marker = text.slice('HOLD_TURN:'.length).trim();
      fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, threadId, turnId }));
      heldTurns.set(threadId + ':' + turnId, { threadId, turnId });
      send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'item-' + turnId, delta: 'HOLDING:' + process.pid } });
      return;
    }
    if (text.startsWith('DELAY_OK:')) {
      const ms = Number(text.slice('DELAY_OK:'.length).trim()) || 150;
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'item-' + turnId, delta: 'CODEX_ACT1_OK:' + process.pid + ':' + turnSeq } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      }, ms);
      return;
    }
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'item-' + turnId, delta: 'CODEX_ACT1_OK:' + process.pid + ':' + turnSeq + ':' + text } });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
  } else if (msg.method === 'turn/interrupt') {
    const key = String(msg.params?.threadId) + ':' + String(msg.params?.turnId);
    const held = heldTurns.get(key);
    if (held) {
      heldTurns.delete(key);
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: held.threadId, turn: { id: held.turnId, status: 'interrupted' } } });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { interrupted: true } });
  }
});
`;

/** Stand-in per-turn agy CLI script (--output-format=stream-json --input-format=stream-json). */
const AGY_PERTURN_STANDIN_SCRIPT = `
const bootEpochMs = performance.timeOrigin + performance.now();
const fs = require('node:fs');
const { spawn } = require('node:child_process');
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
  if (promptText.startsWith('DUMP_ENV')) {
    const body = 'ENV_JSON:' + JSON.stringify(process.env);
    out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: body } });
    out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: body, usage: { input_tokens: 4, output_tokens: 4 } } });
    return;
  }
  if (promptText.startsWith('HOLD_WITH_TREE:')) {
    const marker = promptText.slice('HOLD_WITH_TREE:'.length).trim();
    const childCode = [
      "const fs = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      "const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });",
      "fs.writeFileSync(process.argv[1], JSON.stringify({ rootPid: Number(process.argv[2]), childPid: process.pid, grandchildPid: gc.pid }));",
      "setInterval(() => {}, 60000);",
    ].join(' ');
    spawn(process.execPath, ['-e', childCode, marker, String(process.pid)], { stdio: 'ignore', windowsHide: true });
    out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'RUNNING', step_type: 'PLANNER_RESPONSE', text_delta: 'TREE_STARTED:' + process.pid } });
    setInterval(() => {}, 60000);
    return;
  }
  if (promptText.startsWith('HOLD_UNTIL_KILL:')) {
    const marker = promptText.slice('HOLD_UNTIL_KILL:'.length).trim();
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
    out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'RUNNING', step_type: 'PLANNER_RESPONSE', text_delta: 'HOLDING:' + process.pid } });
    setInterval(() => {}, 60000);
    return;
  }
  if (promptText === 'PING_BENCH') {
    const body = 'AGY_BENCH:' + bootEpochMs.toFixed(3);
    out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: body } });
    out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: body, usage: { input_tokens: 4, output_tokens: 4 } } });
    return;
  }
  out({ event: 'step_update', conversation_id: id, step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'PLANNER_RESPONSE', text_delta: 'AGY_ACT1_OK:' + process.pid + ':' + promptText } });
  out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'AGY_ACT1_OK:' + process.pid + ':' + promptText, usage: { input_tokens: 4, output_tokens: 4 } } });
});
`;

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => {
        if (port >= 4870 && port <= 4875) {
          void allocateFreePort().then(resolve, reject);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function waitForFileJson<T>(filePath: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (raw) {
        try { return JSON.parse(raw) as T; } catch { /* partial write */ }
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for marker file ${filePath}`);
}

async function waitUntilGone(identity: OwnedProcessIdentity, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const obs = await inspectWindowsProcess(identity.pid, identity, false);
    if (obs.state === 'gone' || obs.state === 'reused') return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return false;
}

describe.skipIf(!IS_WIN32 || !BROKER_BINARY)('Activation 1: Provider processes under native Rust Win32 broker (Scenarios 1-14)', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];
  const verifiedPidsToClean: OwnedProcessIdentity[] = [];
  const savedBrokerEnv = process.env[NATIVE_PROVIDER_BROKER_SWITCH];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function writeFixtures(root: string) {
    const acpScript = path.join(root, 'acp-standin.cjs');
    const codexScript = path.join(root, 'codex-standin.cjs');
    const agyScript = path.join(root, 'agy-perturn-standin.cjs');
    fs.writeFileSync(acpScript, ACP_STANDIN_SCRIPT, 'utf8');
    fs.writeFileSync(codexScript, CODEX_STANDIN_SCRIPT, 'utf8');
    fs.writeFileSync(agyScript, AGY_PERTURN_STANDIN_SCRIPT, 'utf8');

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
    const vaultDir = path.join(root, 'vault');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });

    return {
      workDir,
      dataDir,
      vaultDir,
      acpBin: { path: process.execPath, prefixArgs: [acpScript], needsShell: false },
      codexBin: { path: process.execPath, prefixArgs: [codexScript], needsShell: false },
      agyBin: { path: process.execPath, prefixArgs: [agyScript], needsShell: false },
      agyPaths,
    };
  }

  async function bootAppService(opts: {
    root: string;
    fx: ReturnType<typeof writeFixtures>;
    providerBroker: boolean;
    processHost?: boolean;
    processHostOptions?: Parameters<typeof startServer>[0]['nativeHostsOptions'] extends infer T
      ? T extends { processHostOptions?: infer P } ? P : never
      : never;
    providerConfig?: Record<string, unknown>;
    extraDriverOptions?: Record<string, unknown>;
  }) {
    const port = await allocateFreePort();
    const clientDevPort = await allocateFreePort();
    const cfg = loadConfig(
      {
        host: '127.0.0.1',
        port,
        clientDevPort,
        repoRoot: opts.fx.workDir,
        dataDir: opts.fx.dataDir,
        vaultPath: opts.fx.vaultDir,
        indexesDir: path.join(opts.root, 'indexes'),
        paths: {
          localDir: path.join(opts.root, 'local'),
          worktrees: path.join(opts.root, 'worktrees'),
          attachments: path.join(opts.root, 'attachments'),
          backups: path.join(opts.root, 'backups'),
          gateway: path.join(opts.root, 'mcp'),
          updateMarker: path.join(opts.root, 'updating.json'),
          issuesInbox: path.join(opts.root, 'issues-inbox'),
        },
        providers: {
          grokBinary: opts.fx.acpBin.path,
          codexBinary: opts.fx.codexBin.path,
          antigravityBinary: opts.fx.agyBin.path,
          ...(opts.providerConfig ?? {}),
        },
      },
      { ownerOnlyData: false },
    );

    let ctx!: AppContext;
    const service = await startServer({
      config: cfg,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: {
        processHost: opts.processHost ?? true,
        providerV3: true,
        providerBroker: opts.providerBroker,
      },
      nativeHostsOptions: {
        installChannel: 'v2',
        ...(opts.processHostOptions ? { processHostOptions: opts.processHostOptions } : {}),
        defaultV3DriversOptions: {
          grok: {
            bin: opts.fx.acpBin,
            grokHelpProbe: PASSING_GROK_HELP_PROBE,
          },
          antigravity: {
            bin: opts.fx.acpBin,
            agyAcpLiveVerified: true,
          },
          antigravityPerTurn: {
            bin: opts.fx.agyBin,
            paths: opts.fx.agyPaths,
            helpProbe: PASSING_AGY_HELP_PROBE,
            verifyRestrictedRules: () => ({ ok: true }),
          },
          codex: {
            confinedSetup: fixtureSetup, binary: opts.fx.codexBin,
            schemaValidator: async () => ({ version: '0.167.0', gaps: [] }),
          },
          localHermes: {
            bin: opts.fx.acpBin,
            env: { ...process.env, AOS_ACP_AGENT_NAME: 'hermes-agent' },
          },
          ...(opts.extraDriverOptions ?? {}),
        },
      },
      contextFactory: (c, o) => {
        ctx = createContext(c, o);
        return ctx;
      },
    });
    cleanups.push(async () => { await service.stop().catch(() => undefined); });

    const key = readPageKey(opts.fx.dataDir);
    const headers = key ? { cookie: `${pageCookieName(port)}=${key}` } : {};
    const fetchStatus = async (): Promise<NativeHostsStatus> => {
      const res = await fetch(`http://127.0.0.1:${port}/api/native-hosts/status`, { headers });
      expect(res.status).toBe(200);
      return res.json() as Promise<NativeHostsStatus>;
    };

    return { service, ctx, port, headers, fetchStatus };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedBrokerEnv === undefined) delete process.env[NATIVE_PROVIDER_BROKER_SWITCH];
    else process.env[NATIVE_PROVIDER_BROKER_SWITCH] = savedBrokerEnv;
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => undefined);
    }
    while (verifiedPidsToClean.length) {
      const id = verifiedPidsToClean.pop()!;
      await inspectWindowsProcess(id.pid, id, true).catch(() => undefined);
    }
    await shutdownDefaultProviderBroker().catch(() => undefined);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Scenario 1 — Off (must not change)
  // ---------------------------------------------------------------------------
  it('Scenario 1 (Off): every driver receives singleton runtimeJobs and nothing starts or probes the broker for a provider', async () => {
    delete process.env[NATIVE_PROVIDER_BROKER_SWITCH];
    expect(resolveProviderRuntimeJobs()).toBe(runtimeJobs);

    // 1a. Both providerBroker=false and processHost=false (v1 / opt-out)
    {
      const root = mkTemp('act1-s1a-');
      const fx = writeFixtures(root);
      const { ctx, fetchStatus, service } = await bootAppService({ root, fx, providerBroker: false, processHost: false });

      const st = await fetchStatus();
      expect(st.providerBroker).toEqual({ enabled: false, active: false, routing: 'off' });
      const row = st.tracks.find((t) => t.id === 'provider-broker');
      expect(row?.state).toBe('off');

      const startSpy = vi.spyOn(runtimeJobs, 'startRuntime');
      const facade = ctx.nativeHosts!.providerV3!;
      const opened = await facade.openOrResume({
        sessionId: 's1-grok',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      const res = await facade.sendTurn({
        operationId: 's1-op-1',
        orderingScope: 's1-grok',
        sessionId: opened.sessionId,
        text: 'hello-off',
      });
      expect(res.result.state).toBe('finished');
      expect(startSpy).toHaveBeenCalled();
      expect(ctx.nativeHosts!.processHost).toBeUndefined();
      await facade.closeSession(opened.sessionId);
      await service.stop();
    }

    // 1b. v2 default (processHost=true for terminals, providerBroker=false): _processHost runs, yet providers
    // never touch it AND default-OFF ManagedSessions V3 turns never mutate custody.json with V3 owned processes.
    {
      const root = mkTemp('act1-s1b-');
      const fx = writeFixtures(root);
      const { ctx, fetchStatus, service } = await bootAppService({ root, fx, providerBroker: false, processHost: true });
      const st = await fetchStatus();
      expect(st.providerBroker).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(ctx.nativeHosts!.processHost).toBeDefined();
      const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;
      const brokerSpawnSpy = vi.spyOn(broker, 'startRuntimeStreamed');
      const brokerOwnSpy = vi.spyOn(broker, 'ownRuntime');
      const brokerInspectSpy = vi.spyOn(broker, 'inspectPid');
      const psSpy = vi.spyOn(runtimeJobs, 'startRuntime');

      const session = ctx.agents.managed!.create({
        idempotencyKey: 's1b-create',
        title: 'S1b default-OFF v2',
        provider: 'grok',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: true },
      });
      const action = await ctx.agents.managed!.send(session.id, { idempotencyKey: 's1b-k1', text: 'hello-v2-default-off' });
      const deadline = Date.now() + 15_000;
      const findAction = () => ctx.orchestration.store.state.managed.actions.find((a) => a.id === action.id);
      while (Date.now() < deadline) {
        const cur = findAction();
        if (cur?.terminalResult !== undefined || ctx.agents.managed!.get(session.id).execution === 'idle') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(findAction()?.delivery).toBe('acknowledged');
      expect(findAction()?.terminalResult?.state).toBe('finished');
      expect(psSpy).toHaveBeenCalled();
      expect(brokerSpawnSpy).not.toHaveBeenCalled();
      expect(brokerOwnSpy).not.toHaveBeenCalled();
      expect(brokerInspectSpy).not.toHaveBeenCalled();
      // Default-OFF V3 turn must NOT stamp rust-broker custodyBackend or record V3 processes into custody.json.
      const rec = ctx.agents.managed!.custody.get(session.id);
      expect(rec?.custodyBackend).toBeUndefined();
      expect(rec?.processes ?? []).toHaveLength(0);
      await service.stop();
    }
  }, 60_000);

  it('Scenario 1c (Off, unconfirmed forced stop): Claude and ACP keep exact da877119 behavior (generation job ended, no cleanup-pending, fresh transport on next turn, background-shell survivor branch off)', async () => {
    const root = mkTemp('act1-s1c-');
    const fx = writeFixtures(root);
    const { ctx, service } = await bootAppService({ root, fx, providerBroker: false, processHost: true });
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;

    // 1. Claude V3 (switch OFF): unconfirmed forced stop (teardownQuery did not confirm exit) MUST NOT throw
    //    or write custody.cleanupPending before running keptJobs.endJob(generation, { adopt: true }).
    let resolveClaudeTurn: ((v: { readonly operationId: string; readonly state: 'interrupted'; readonly executionEnded: false; readonly resourceState: 'release_unconfirmed' }) => void) | undefined;
    let claudeTurnStartedResolve!: () => void;
    const claudeTurnStarted = new Promise<void>((r) => { claudeTurnStartedResolve = r; });
    const existingClaude = facade.listDrivers().find((d) => d.id === 'claude')!;
    const standInClaudeCaps = {
      ...existingClaude.capabilities,
      interactiveApprovals: false,
      interactiveQuestions: false,
      nativeTitleSync: false,
      fork: false,
      rewind: false,
      compact: false,
    };
    const standInClaudeDriver: ProviderDriver = {
      id: 'claude',
      lifecycle: existingClaude.lifecycle,
      capabilities: standInClaudeCaps,
      openSession: async (spec) => ({
        sessionId: spec.sessionId,
        provider: 'claude',
        nativeId: `claude-standin-${spec.sessionId}`,
        capabilities: standInClaudeCaps,
        dispatchTurn: (input, sink) => {
          sink.identified?.(`claude-standin-${spec.sessionId}`);
          sink.acknowledged?.(`turn-${input.operationId}`);
          claudeTurnStartedResolve();
          return new Promise((resolve) => { resolveClaudeTurn = resolve; });
        },
        cancelTurn: async () => ({
          cancelled: false,
          cooperative: false,
          executionEnded: false,
          resourcesReleased: false,
          detail: 'Simulated Claude teardownQuery did not confirm exit.',
        }),
        close: async () => {
          resolveClaudeTurn?.({ operationId: 'closed', state: 'interrupted', executionEnded: false, resourceState: 'release_unconfirmed' });
        },
      }),
    };
    facade.unregisterDriver('claude');
    facade.registerDriver(standInClaudeDriver);

    const claudeSession = managed.create({
      idempotencyKey: 's1c-claude-create',
      title: 'S1c Claude OFF',
      provider: 'claude',
      cwd: fx.workDir,
      config: { model: 'claude-sonnet-4-5', policy: 'review', trustRuntime: true },
    });
    const claudeAction = await managed.send(claudeSession.id, { idempotencyKey: 's1c-claude-k1', text: 'hold-claude' });
    await Promise.race([
      claudeTurnStarted,
      new Promise<never>((_, reject) => setTimeout(() => {
        const cur = ctx.orchestration.store.state.managed.actions.find((a) => a.id === claudeAction.id);
        reject(new Error(`Claude stand-in turn did not start within 5s: ${JSON.stringify(cur)}`));
      }, 5_000)),
    ]);

    const claudeRec = managed.custody.get(claudeSession.id)!;
    const claudeGen = claudeRec.generation;
    const origIsAttached = runtimeJobs.isAttached.bind(runtimeJobs);
    const origEndJob = runtimeJobs.endJob.bind(runtimeJobs);
    const isAttachedSpy = vi.spyOn(runtimeJobs, 'isAttached').mockImplementation((key) => key === claudeGen || origIsAttached(key));
    const endJobSpy = vi.spyOn(runtimeJobs, 'endJob').mockImplementation(async (key, opts) => {
      if (key === claudeGen) return { result: 'ended', remaining: 0 };
      return origEndJob(key, opts);
    });
    const cleanupPendingSpy = vi.spyOn(managed.custody, 'cleanupPending');

    // endCustody invokes live.handle.endOwned(): with switch OFF, unconfirmed forceStop MUST NOT throw or call cleanupPending,
    // and MUST proceed to keptJobs.endJob(generation, { adopt: true }).
    await expect(
      managed.endCustody(claudeSession.id, claudeAction.id, claudeRec.revision, 's1c-claude-end'),
    ).resolves.toBeDefined();
    expect(cleanupPendingSpy).not.toHaveBeenCalled();
    expect(endJobSpy).toHaveBeenCalledWith(claudeGen, { adopt: true });

    resolveClaudeTurn?.({ operationId: claudeAction.id, state: 'interrupted', executionEnded: false, resourceState: 'release_unconfirmed' });
    isAttachedSpy.mockRestore();
    endJobSpy.mockRestore();

    // 2. Grok ACP (switch OFF):
    //    (a) ManagedSessions endOwned with unconfirmed forceStop still runs keptJobs.endJob and never writes cleanupPending.
    const grokMarker = path.join(root, 's1c-grok-ms.json');
    const grokSession = managed.create({
      idempotencyKey: 's1c-grok-create',
      title: 'S1c Grok OFF',
      provider: 'grok',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: true },
    });
    const grokAction = await managed.send(grokSession.id, { idempotencyKey: 's1c-grok-k1', text: `HOLD_UNTIL_KILL:${grokMarker}` });
    const grokInfo = await waitForFileJson<{ pid: number }>(grokMarker);
    const grokObs = await inspectWindowsProcess(grokInfo.pid, undefined, false);
    if (grokObs.identity) verifiedPidsToClean.push(grokObs.identity);

    const grokRec = managed.custody.get(grokSession.id)!;
    const grokGen = grokRec.generation;
    const forceStopSpy = vi.spyOn(facade, 'forceStop').mockResolvedValueOnce({
      cancelled: false,
      cooperative: false,
      executionEnded: false,
      resourcesReleased: false,
      detail: 'Simulated ACP CANCEL_GRACE_MS miss.',
    });
    const grokAttachedSpy = vi.spyOn(runtimeJobs, 'isAttached').mockImplementation((key) => key === grokGen || origIsAttached(key));
    const grokEndJobSpy = vi.spyOn(runtimeJobs, 'endJob').mockImplementation(async (key, opts) => {
      if (key === grokGen) return { result: 'ended', remaining: 0 };
      return origEndJob(key, opts);
    });
    cleanupPendingSpy.mockClear();

    await expect(
      managed.endCustody(grokSession.id, grokAction.id, grokRec.revision, 's1c-grok-end'),
    ).resolves.toBeDefined();
    expect(cleanupPendingSpy).not.toHaveBeenCalled();
    expect(grokEndJobSpy).toHaveBeenCalledWith(grokGen, { adopt: true });

    forceStopSpy.mockRestore();
    grokAttachedSpy.mockRestore();
    grokEndJobSpy.mockRestore();
    await facade.closeSession(grokSession.id).catch(() => undefined);

    //    (b) AcpDriver (switch OFF): when forceEnd() misses CANCEL_GRACE_MS ({ ended: false, resourcesReleased: false }),
    //        transportAlive MUST flip to false so the force-ended process never receives the next turn, and reopening gets a fresh PID.
    let suppressFirstForceEnd = true;
    const rawTransports: Array<{ close: () => Promise<void> }> = [];
    cleanups.push(async () => {
      for (const t of rawTransports) await t.close().catch(() => undefined);
    });
    const acpDriver = createAcpDriver({
      dialect: 'grok',
      bin: fx.acpBin,
      grokHelpProbe: PASSING_GROK_HELP_PROBE,
      transportFactory: async (launch) => {
        const real = await createStdioAcpTransport(launch);
        rawTransports.push(real);
        return {
          ...real,
          async forceEnd() {
            if (suppressFirstForceEnd) {
              suppressFirstForceEnd = false;
              return { ended: false, resourcesReleased: false };
            }
            return real.forceEnd();
          },
        };
      },
    });
    const acpSess1 = await acpDriver.openSession({
      sessionId: 's1c-acp-1',
      provider: 'grok',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
    });
    const acpMarker1 = path.join(root, 's1c-acp-1.json');
    const acpTurn1 = acpSess1.dispatchTurn(
      { operationId: 's1c-acp-op1', orderingScope: 's1c-acp-1', text: `HOLD_UNTIL_KILL:${acpMarker1}` },
      { emit: () => undefined },
    );
    const acpInfo1 = await waitForFileJson<{ pid: number }>(acpMarker1);
    const acpObs1 = await inspectWindowsProcess(acpInfo1.pid, undefined, false);
    if (acpObs1.identity) verifiedPidsToClean.push(acpObs1.identity);

    const acpCancel = await acpSess1.cancelTurn('s1c-acp-op1', { cooperative: false, reason: 'Unconfirmed forced stop OFF' });
    expect(acpCancel.cancelled).toBe(false);
    expect(acpCancel.resourcesReleased).toBe(false);
    expect(acpCancel.detail).toContain('unconfirmed');
    // Next turn on the force-ended transport MUST fail with TRANSPORT_CLOSED (never sent into the old process!).
    await expect(
      acpSess1.dispatchTurn(
        { operationId: 's1c-acp-op2', orderingScope: 's1c-acp-1', text: 'must-not-reuse-force-ended' },
        { emit: () => undefined },
      ),
    ).rejects.toMatchObject({ code: 'TRANSPORT_CLOSED' });

    // Reopening gets a fresh transport with a distinct PID.
    await acpSess1.close().catch(() => undefined);
    await acpTurn1.catch(() => undefined);
    const acpSess2 = await acpDriver.openSession({
      sessionId: 's1c-acp-1',
      provider: 'grok',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
    });
    const acpRes2 = await acpSess2.dispatchTurn(
      { operationId: 's1c-acp-op3', orderingScope: 's1c-acp-1', text: 'fresh-transport' },
      { emit: () => undefined },
    );
    expect(acpRes2.state).toBe('finished');
    const pidMatch = /ACP_ACT1_OK:[^:]+:(\d+):/.exec(acpRes2.text ?? '');
    expect(pidMatch).not.toBeNull();
    expect(Number(pidMatch![1])).not.toBe(acpInfo1.pid);
    await acpSess2.close().catch(() => undefined);
    for (const t of rawTransports) await t.close().catch(() => undefined);

    // 3. Background-shell survivor branch (service.ts:1629) MUST stay OFF when providerBroker is OFF!
    const bgChild = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    const bgObs = await inspectWindowsProcess(bgChild.pid!, undefined, false);
    expect(bgObs.state).toBe('same');
    const bgId = bgObs.identity!;
    verifiedPidsToClean.push(bgId);

    await managed.handleV3BackgroundShellHandoff({
      sessionId: claudeSession.id,
      operationId: 's1c-bg-op',
      generation: 's1c-bg-gen-unattached',
      cwd: fx.workDir,
      commands: ['node -e keepalive'],
      tree: {
        job: 'unavailable',
        atExit: {
          live: 1,
          survivors: [{ pid: bgId.pid, createdAt: bgId.createdAt, executable: bgId.executable, role: 'other', appContainer: false, parentAlive: false }],
        },
      },
    });
    const bgAfter = await inspectWindowsProcess(bgId.pid, bgId, false);
    expect(bgAfter.state).toBe('same');

    await service.stop();
  }, 60_000);

  // ---------------------------------------------------------------------------
  // Scenario 2 — On, healthy (Codex, Gemini ACP, Gemini per-turn, Grok)
  // ---------------------------------------------------------------------------
  it('Scenario 2 (On, healthy): Codex, Gemini ACP, Gemini per-turn, and Grok complete and each is listed as a broker job member by PID and creation time', async () => {
    const root = mkTemp('act1-s2-');
    const fx = writeFixtures(root);
    const { ctx } = await bootAppService({ root, fx, providerBroker: true, processHost: true });
    const facade = ctx.nativeHosts!.providerV3!;
    const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;
    expect(broker.health().backend).toBe('rust-broker-5b');
    expect(broker.health().serviceVerified).toBe(true);

    const seenBrokerMembers: Array<{ label: string; pid: number; createdAtNs: string }> = [];
    const origSpawn = broker.startRuntimeStreamed.bind(broker);
    const spawnedKeys: Array<{ key: string; pid: number; createdAtNs: string }> = [];
    vi.spyOn(broker, 'startRuntimeStreamed').mockImplementation(async (key, req, onExit, watch, timeoutMs) => {
      const reply = await origSpawn(key, req, onExit, watch, timeoutMs);
      if (reply.result === 'started') {
        const snap = await broker.members(key);
        const found = snap.members.find((m) => m.pid === reply.identity.pid && m.createdAtNs === reply.identity.createdAtNs);
        expect(snap.attached).toBe(true);
        expect(found).toBeDefined();
        spawnedKeys.push({ key, pid: reply.identity.pid, createdAtNs: reply.identity.createdAtNs });
      }
      return reply;
    });

    // 1. Codex
    const codexOpen = await facade.openOrResume({
      sessionId: 's2-codex',
      provider: 'codex',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
    });
    const codexRes = await facade.sendTurn({ operationId: 's2-op-codex', orderingScope: 's2-codex', sessionId: codexOpen.sessionId, text: 'hello-codex' });
    expect(codexRes.result.state).toBe('finished');
    const codexOwned = facade.getOwnedProcesses(codexOpen.sessionId);
    expect(codexOwned.length).toBeGreaterThanOrEqual(1);
    // Canonical Windows FILETIME ticks (18 digits, 1601 epoch), never raw 19-digit Unix ns!
    expect(/^\d{18}$/.test(codexOwned[0]!.createdAt)).toBe(true);
    seenBrokerMembers.push({ label: 'codex', pid: codexOwned[0]!.pid, createdAtNs: spawnedKeys.at(-1)!.createdAtNs });

    // 2. Gemini / Antigravity ACP (`acp-driver.ts`)
    const agyAcpOpen = await facade.openOrResume({
      sessionId: 's2-agy-acp',
      provider: 'antigravity',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'default', policy: 'review', trustRuntime: false },
    });
    const agyAcpRes = await facade.sendTurn({ operationId: 's2-op-agy-acp', orderingScope: 's2-agy-acp', sessionId: agyAcpOpen.sessionId, text: 'hello-agy-acp' });
    expect(agyAcpRes.result.state).toBe('finished');
    const agyAcpOwned = facade.getOwnedProcesses(agyAcpOpen.sessionId);
    expect(agyAcpOwned.length).toBe(1);
    expect(/^\d{18}$/.test(agyAcpOwned[0]!.createdAt)).toBe(true);
    seenBrokerMembers.push({ label: 'antigravity-acp', pid: agyAcpOwned[0]!.pid, createdAtNs: spawnedKeys.at(-1)!.createdAtNs });

    // 3. Gemini / Antigravity per-turn (`antigravity-perturn-driver.ts` via project-restricted)
    const agyPtOpen = await facade.openOrResume({
      sessionId: 's2-agy-pt',
      provider: 'antigravity',
      visibility: 'durable',
      confinement: 'project-restricted',
      cwd: fx.workDir,
      config: { model: 'default', policy: 'review', trustRuntime: false },
    });
    const agyPtRes = await facade.sendTurn({ operationId: 's2-op-agy-pt', orderingScope: 's2-agy-pt', sessionId: agyPtOpen.sessionId, text: 'hello-agy-pt' });
    expect(agyPtRes.result.state).toBe('finished');
    seenBrokerMembers.push({ label: 'antigravity-perturn', pid: spawnedKeys.at(-1)!.pid, createdAtNs: spawnedKeys.at(-1)!.createdAtNs });

    // 4. Grok (`acp-driver.ts`)
    const grokOpen = await facade.openOrResume({
      sessionId: 's2-grok',
      provider: 'grok',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
    });
    const grokRes = await facade.sendTurn({ operationId: 's2-op-grok', orderingScope: 's2-grok', sessionId: grokOpen.sessionId, text: 'hello-grok' });
    expect(grokRes.result.state).toBe('finished');
    const grokOwned = facade.getOwnedProcesses(grokOpen.sessionId);
    expect(grokOwned.length).toBe(1);
    expect(/^\d{18}$/.test(grokOwned[0]!.createdAt)).toBe(true);
    seenBrokerMembers.push({ label: 'grok', pid: grokOwned[0]!.pid, createdAtNs: spawnedKeys.at(-1)!.createdAtNs });

    expect(spawnedKeys.length).toBeGreaterThanOrEqual(4);
    expect(seenBrokerMembers.map((m) => m.label)).toEqual(['codex', 'antigravity-acp', 'antigravity-perturn', 'grok']);
  }, 60_000);

  // ---------------------------------------------------------------------------
  // Scenario 3 — System row: ready before first placement, live only after
  // ---------------------------------------------------------------------------
  it('Scenario 3 (System row truthful): says ready (not live) with switch on before any provider process is placed, then live once placed', async () => {
    const root = mkTemp('act1-s3-');
    const fx = writeFixtures(root);
    const { ctx, fetchStatus } = await bootAppService({ root, fx, providerBroker: true, processHost: true });

    const before = await fetchStatus();
    expect(before.providerBroker.enabled).toBe(true);
    expect(before.providerBroker.active).toBe(false);
    expect(before.providerBroker.routing).toBe('ready');
    const rowBefore = before.tracks.find((t) => t.id === 'provider-broker');
    expect(rowBefore?.state).toBe('ready');
    expect(rowBefore?.summary.toLowerCase()).toContain('ready');
    expect(rowBefore?.summary.toLowerCase()).not.toContain('live');

    // A bare ProviderBrokerJobs.inspect() call (which triggers onBrokerRoute({ op: 'inspect' })) MUST NOT flip ready -> live.
    const pbJobs = ctx.nativeHosts!.providerBrokerJobs;
    expect(pbJobs).toBeDefined();
    await pbJobs!.inspect(process.pid);
    const afterInspect = await fetchStatus();
    expect(afterInspect.providerBroker.active).toBe(false);
    expect(afterInspect.providerBroker.routing).toBe('ready');
    expect(afterInspect.tracks.find((t) => t.id === 'provider-broker')?.state).toBe('ready');

    // Run one real turn so a provider process is placed in a broker job.
    const facade = ctx.nativeHosts!.providerV3!;
    const opened = await facade.openOrResume({
      sessionId: 's3-grok',
      provider: 'grok',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
    });
    const res = await facade.sendTurn({ operationId: 's3-op-1', orderingScope: 's3-grok', sessionId: opened.sessionId, text: 'hello-live' });
    expect(res.result.state).toBe('finished');

    const after = await fetchStatus();
    expect(after.providerBroker.enabled).toBe(true);
    expect(after.providerBroker.active).toBe(true);
    expect(after.providerBroker.routing).toBe('win32-broker');
    const rowAfter = after.tracks.find((t) => t.id === 'provider-broker');
    expect(rowAfter?.state).toBe('live-in-v2');
    expect(rowAfter?.summary.toLowerCase()).toContain('live');

    // Close session so broker is idle, wait briefly for activeKeys to drain, then kill broker:
    // status MUST stop reporting active=true / win32-broker and say fallback (never ready)!
    await facade.closeSession(opened.sessionId);
    const drainDeadline = Date.now() + 2_000;
    while (pbJobs!.activeRustKeys().length > 0 && Date.now() < drainDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;
    broker.killBrokerForTesting();
    const idleDeadDeadline = Date.now() + 5_000;
    let afterIdleDeath = await fetchStatus();
    while (afterIdleDeath.providerBroker.active && Date.now() < idleDeadDeadline) {
      await new Promise((r) => setTimeout(r, 50));
      afterIdleDeath = await fetchStatus();
    }
    expect(afterIdleDeath.providerBroker.active).toBe(false);
    expect(afterIdleDeath.providerBroker.routing).toBe('fallback');
  }, 45_000);

  it('Scenario 3b (Item 8 — Broker death status, no ready window): status says fallback immediately on broker death with placedCount=0 and during restart with zero ready window', async () => {
    // 3b-1: Broker dies while idle BEFORE any provider process has ever been placed (placedCount === 0).
    // Status MUST say fallback (never ready!).
    {
      const root = mkTemp('act1-s3b-idle-');
      const fx = writeFixtures(root);
      const { ctx, fetchStatus, service } = await bootAppService({ root, fx, providerBroker: true, processHost: true });
      const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;

      const before = await fetchStatus();
      expect(before.providerBroker.routing).toBe('ready');

      broker.killBrokerForTesting();
      const deadline = Date.now() + 5_000;
      while (broker.health().ready && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(broker.health().ready).toBe(false);

      const after = await fetchStatus();
      expect(after.providerBroker.active).toBe(false);
      expect(after.providerBroker.routing).toBe('fallback');
      expect(after.tracks.find((t) => t.id === 'provider-broker')?.state).toBe('fallback');
      await service.stop();
    }

    // 3b-2: Broker dies mid-turn while restart (ensureStarted) is stalled -> EVERY status sample from
    // onBrokerExit through turn finish while !broker.health().ready MUST say fallback (never ready!).
    {
      const root = mkTemp('act1-s3b-mid-');
      const fx = writeFixtures(root);
      const { ctx, service } = await bootAppService({ root, fx, providerBroker: true, processHost: true });
      const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;
      const facade = ctx.nativeHosts!.providerV3!;

      const opened = await facade.openOrResume({
        sessionId: 's3b-grok',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      const marker = path.join(root, 's3b-hold.json');
      const turnPromise = facade.sendTurn({
        operationId: 's3b-op-1',
        orderingScope: 's3b-grok',
        sessionId: opened.sessionId,
        text: `HOLD_UNTIL_KILL:${marker}`,
      });
      await waitForFileJson<{ pid: number }>(marker);

      // Hold broker.ensureStarted() on a deferred promise so we deterministically inspect the post-crash window.
      const origEnsure = broker.ensureStarted.bind(broker);
      let releaseRestart!: () => void;
      const restartGate = new Promise<void>((r) => { releaseRestart = r; });
      const ensureSpy = vi.spyOn(broker, 'ensureStarted').mockImplementation(async () => {
        await restartGate;
        return origEnsure();
      });

      const observedRoutings: string[] = [];
      const observedStates: string[] = [];
      const sample = () => {
        const st = ctx.nativeHosts!.status();
        observedRoutings.push(st.providerBroker.routing);
        observedStates.push(st.tracks.find((t) => t.id === 'provider-broker')?.state ?? 'missing');
      };

      const unsub = broker.onBrokerExit(() => { sample(); });
      cleanups.push(unsub);

      try {
        broker.killBrokerForTesting();
        const deadDeadline = Date.now() + 5_000;
        while (broker.health().ready && Date.now() < deadDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        sample();
        await Promise.race([
          turnPromise.catch(() => undefined),
          new Promise((r) => setTimeout(r, 4_000)),
        ]);
        // Sample again while broker is still dead and restart has not completed.
        sample();
      } finally {
        releaseRestart();
        ensureSpy.mockRestore();
      }

      expect(observedRoutings.length).toBeGreaterThanOrEqual(3);
      expect(observedRoutings.every((r) => r === 'fallback'), `must never say ready after broker death; samples=${JSON.stringify(observedRoutings)}`).toBe(true);
      expect(observedStates.every((s) => s === 'fallback'), `track state must never say ready after broker death; samples=${JSON.stringify(observedStates)}`).toBe(true);

      await turnPromise.catch(() => undefined);
      await facade.closeSession(opened.sessionId).catch(() => undefined);
      await service.stop();
    }
  }, 60_000);

  // ---------------------------------------------------------------------------
  // Scenario 4 — Environment parity (switch OFF vs switch ON, subscription route)
  // ---------------------------------------------------------------------------
  it('Scenario 4 (Environment parity): each provider receives the exact same allowlisted env set ON vs OFF with zero decoy API keys leaked', async () => {
    const decoys: Record<string, string> = {
      OPENAI_API_KEY: 'sk-decoy-openai-never-leak-123456',
      ANTHROPIC_API_KEY: 'sk-ant-decoy-never-leak-123456',
      GEMINI_API_KEY: 'AIza-decoy-gemini-never-leak-123456',
      XAI_API_KEY: 'xai-decoy-grok-never-leak-123456',
      AOS_DECOY_UNALLOWLISTED: 'should-not-cross-into-provider',
    };
    const savedDecoys: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(decoys)) {
      savedDecoys[k] = process.env[k];
      process.env[k] = v;
    }
    cleanups.push(() => {
      for (const [k, prev] of Object.entries(savedDecoys)) {
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    });

    const captureEnvs = async (providerBroker: boolean) => {
      const root = mkTemp(`act1-s4-${providerBroker ? 'on' : 'off'}-`);
      const fx = writeFixtures(root);
      const { ctx, service } = await bootAppService({
        root,
        fx,
        providerBroker,
        processHost: providerBroker,
        providerConfig: { codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' } },
      });
      const facade = ctx.nativeHosts!.providerV3!;
      const parseEnv = (text: string): Record<string, string> => {
        const idx = text.indexOf('ENV_JSON:');
        expect(idx).toBeGreaterThanOrEqual(0);
        const raw = JSON.parse(text.slice(idx + 'ENV_JSON:'.length)) as Record<string, string>;
        const out: Record<string, string> = {};
        for (const k of Object.keys(raw).sort()) {
          // Strip per-run random temp paths (e.g. HOME / USERPROFILE overrides if any point inside temp root).
          out[k.toUpperCase()] = String(raw[k]).replaceAll(root, '<runRoot>');
        }
        return out;
      };

      const runOne = async (
        sessionId: string,
        provider: 'codex' | 'antigravity' | 'grok',
        confinement: 'standard-local' | 'project-restricted',
      ) => {
        const opened = await facade.openOrResume({
          sessionId,
          provider,
          visibility: 'durable',
          confinement,
          cwd: fx.workDir,
          config: { model: provider === 'codex' ? 'gpt-5.4' : 'default', policy: 'review', trustRuntime: false },
        });
        const res = await facade.sendTurn({ operationId: `op-${sessionId}`, orderingScope: sessionId, sessionId: opened.sessionId, text: 'DUMP_ENV' });
        expect(res.result.state).toBe('finished');
        await facade.closeSession(opened.sessionId);
        return parseEnv(res.result.text ?? '');
      };

      const results = {
        codex: await runOne('s4-codex', 'codex', 'standard-local'),
        agyAcp: await runOne('s4-agy-acp', 'antigravity', 'standard-local'),
        agyPt: await runOne('s4-agy-pt', 'antigravity', 'project-restricted'),
        grok: await runOne('s4-grok', 'grok', 'standard-local'),
      };
      await service.stop();
      return results;
    };

    const offEnvs = await captureEnvs(false);
    const onEnvs = await captureEnvs(true);

    for (const key of ['codex', 'agyAcp', 'agyPt', 'grok'] as const) {
      expect(Object.keys(onEnvs[key]).sort(), `${key} env keys`).toEqual(Object.keys(offEnvs[key]).sort());
      expect(onEnvs[key], `${key} env values`).toEqual(offEnvs[key]);
      // Subscription / clean allowlist invariant: Codex ChatGPT route must NEVER see OPENAI_API_KEY; none may see AOS_DECOY_UNALLOWLISTED.
      expect(onEnvs[key].AOS_DECOY_UNALLOWLISTED).toBeUndefined();
      if (key === 'codex') {
        expect(onEnvs[key].OPENAI_API_KEY).toBeUndefined();
      }
    }
  }, 90_000);

  // ---------------------------------------------------------------------------
  // Scenario 5 — Stop ends provider process + every descendant, and nothing else
  // ---------------------------------------------------------------------------
  it('Scenario 5 (Stop ends tree): stopping a turn ends provider root, child, and grandchild (all verified gone by PID+createdAt) without touching unrelated sibling', async () => {
    const root = mkTemp('act1-s5-');
    const fx = writeFixtures(root);
    const { ctx } = await bootAppService({ root, fx, providerBroker: true, processHost: true });
    const facade = ctx.nativeHosts!.providerV3!;

    // Start an unrelated sibling process that MUST remain alive.
    const sibling = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    const sibObs = await inspectWindowsProcess(sibling.pid!, undefined, false);
    expect(sibObs.state).toBe('same');
    const siblingId = sibObs.identity!;
    verifiedPidsToClean.push(siblingId);

    for (const target of [
      { id: 's5-grok', provider: 'grok' as const, confinement: 'standard-local' as const },
      { id: 's5-agy-pt', provider: 'antigravity' as const, confinement: 'project-restricted' as const },
    ]) {
      const marker = path.join(root, `${target.id}-tree.json`);
      const opened = await facade.openOrResume({
        sessionId: target.id,
        provider: target.provider,
        visibility: 'durable',
        confinement: target.confinement,
        cwd: fx.workDir,
        config: { model: 'default', policy: 'review', trustRuntime: false },
      });
      const turnPromise = facade.sendTurn({
        operationId: `op-${target.id}`,
        orderingScope: target.id,
        sessionId: opened.sessionId,
        text: `HOLD_WITH_TREE:${marker}`,
      });
      const pids = await waitForFileJson<{ rootPid: number; childPid: number; grandchildPid: number }>(marker);
      const ids: OwnedProcessIdentity[] = [];
      for (const p of [pids.rootPid, pids.childPid, pids.grandchildPid]) {
        const obs = await inspectWindowsProcess(p, undefined, false);
        expect(obs.state, `pre-stop pid=${p}`).toBe('same');
        ids.push(obs.identity!);
        verifiedPidsToClean.push(obs.identity!);
      }

      const stopRes = await facade.forceStop(`op-${target.id}`, 'Scenario 5 stop');
      expect(stopRes.cancelled).toBe(true);
      expect(stopRes.executionEnded).toBe(true);
      expect(stopRes.resourcesReleased).toBe(true);
      await turnPromise.catch(() => undefined);

      for (const id of ids) {
        expect(await waitUntilGone(id, 8_000), `${target.id} pid=${id.pid} must be gone`).toBe(true);
      }
      // Unrelated sibling MUST still be the exact same live process!
      const sibAfter = await inspectWindowsProcess(siblingId.pid, siblingId, false);
      expect(sibAfter.state).toBe('same');
    }
  }, 60_000);

  // ---------------------------------------------------------------------------
  // Scenario 6 — Surviving descendant reported as unresolved (Stop never lies)
  // ---------------------------------------------------------------------------
  it('Scenario 6 (Surviving descendant): Stop never reports success over a live descendant and retains unresolved custody', async () => {
    const root = mkTemp('act1-s6-');
    const fx = writeFixtures(root);
    const { ctx } = await bootAppService({ root, fx, providerBroker: true, processHost: true });
    const facade = ctx.nativeHosts!.providerV3!;
    const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;

    // Spawn a real live descendant process to serve as the surviving member in members(key).
    const survivor = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    const survObs = await inspectWindowsProcess(survivor.pid!, undefined, false);
    expect(survObs.state).toBe('same');
    const survivorId = survObs.identity!;
    verifiedPidsToClean.push(survivorId);

    // Intercept terminateTree once to report a live remaining descendant (while keeping the key attached!).
    let simulateSurvivor = true;
    const origTerminateTree = broker.terminateTree.bind(broker);
    const origMembers = broker.members.bind(broker);
    vi.spyOn(broker, 'terminateTree').mockImplementation(async (key, options) => {
      if (simulateSurvivor) {
        return { result: 'remaining', remaining: 1 };
      }
      return origTerminateTree(key, options);
    });
    vi.spyOn(broker, 'members').mockImplementation(async (key) => {
      const snap = await origMembers(key);
      if (simulateSurvivor) {
        return {
          attached: true,
          runtimeAlive: false,
          members: [
            ...snap.members,
            {
              pid: survivorId.pid,
              createdAtNs: survivorId.createdAt,
              executablePath: survivorId.executable,
              role: 'other',
              state: 'running',
            },
          ],
        };
      }
      return snap;
    });

    const marker = path.join(root, 's6-grok.json');
    const opened = await facade.openOrResume({
      sessionId: 's6-grok',
      provider: 'grok',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
    });
    const turnPromise = facade.sendTurn({
      operationId: 's6-op-1',
      orderingScope: 's6-grok',
      sessionId: opened.sessionId,
      text: `HOLD_UNTIL_KILL:${marker}`,
    });
    await waitForFileJson<{ pid: number }>(marker);

    // First Stop sees surviving descendant -> MUST NOT claim success, and ownedProcesses() MUST keep returning identity!
    const stopRes = await facade.forceStop('s6-op-1', 'Scenario 6 stop with survivor');
    expect(stopRes.cancelled).toBe(false);
    expect(stopRes.resourcesReleased).toBe(false);
    expect(stopRes.detail?.toLowerCase()).toMatch(/unresolved|remaining|unconfirmed/);
    expect(facade.getOwnedProcesses(opened.sessionId).length).toBeGreaterThanOrEqual(1);

    // Also verify Antigravity per-turn refuses to claim Stop succeeded over a surviving descendant
    // (including when the root exits while a descendant remains in the job!).
    const agyMarker = path.join(root, 's6-agy-pt.json');
    const agyOpen = await facade.openOrResume({
      sessionId: 's6-agy-pt',
      provider: 'antigravity',
      visibility: 'durable',
      confinement: 'project-restricted',
      cwd: fx.workDir,
      config: { model: 'default', policy: 'review', trustRuntime: false },
    });
    const agyTurn = facade.sendTurn({
      operationId: 's6-op-agy',
      orderingScope: 's6-agy-pt',
      sessionId: agyOpen.sessionId,
      text: `HOLD_UNTIL_KILL:${agyMarker}`,
    });
    await waitForFileJson<{ pid: number }>(agyMarker);
    const agyStop = await facade.forceStop('s6-op-agy', 'Scenario 6 agy stop with survivor');
    expect(agyStop.cancelled).toBe(false);
    expect(agyStop.resourcesReleased).toBe(false);
    expect(agyStop.detail?.toLowerCase()).toMatch(/unresolved|remaining|unconfirmed/);

    // Drive a surviving-descendant forced end through ManagedSessions.endCustody (live.handle.endOwned) -> must reject and retain cleanup-pending!
    const msMarker = path.join(root, 's6-ms-grok.json');
    const msSession = ctx.agents.managed!.create({
      idempotencyKey: 's6-ms-create',
      title: 'S6 ManagedSessions survivor',
      provider: 'grok',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: true },
    });
    const msAction = await ctx.agents.managed!.send(msSession.id, { idempotencyKey: 's6-ms-k1', text: `HOLD_UNTIL_KILL:${msMarker}` });
    await waitForFileJson<{ pid: number }>(msMarker);
    const preRec = ctx.agents.managed!.custody.get(msSession.id)!;
    await expect(
      ctx.agents.managed!.endCustody(msSession.id, msAction.id, preRec.revision, 's6-ms-end'),
    ).rejects.toThrow(/unresolved|remaining|unconfirmed/i);
    const msCustody = ctx.agents.managed!.custody.get(msSession.id);
    expect(msCustody?.state).toBe('cleanup-pending');
    expect(msCustody?.ending?.state).toBe('unconfirmed');
    expect(msCustody?.custodyBackend).toBe('rust-broker');

    // Closing a session drops its routing entry, and stdin EOF does not end a
    // HOLD_UNTIL_KILL turn. Retry the exact stops while they are still reachable.
    simulateSurvivor = false;
    for (const operation of ['s6-op-1', 's6-op-agy']) {
      const stopped = await facade.forceStop(operation, 'Scenario 6 retry without survivor');
      expect(stopped, operation + ' ' + stopped.detail).toMatchObject({ cancelled: true, executionEnded: true, resourcesReleased: true });
    }
    const recovered = await ctx.agents.managed!.endCustody(msSession.id, msAction.id, msCustody!.revision, 's6-ms-retry');
    // The end receipt proves the process stopped. It cannot decide the outcome of submitted work.
    expect(recovered.ending).toMatchObject({ key: 's6-ms-retry', state: 'completed' });
    expect(recovered.processes.some(p => p.observed === 'same')).toBe(false);
    await Promise.allSettled([turnPromise, agyTurn]);
    for (const id of [opened.sessionId, agyOpen.sessionId, msSession.id]) await facade.closeSession(id);
    expect((await inspectWindowsProcess(survivorId.pid, survivorId, false)).state).toBe('same');
  }, 60_000);

  // ---------------------------------------------------------------------------
  // Scenario 7 — Codex shared app-server
  // ---------------------------------------------------------------------------
  it('Scenario 7 (Codex shared app-server): stopping one conversation does not end the shared server; pool shutdown ends it cleanly', async () => {
    const root = mkTemp('act1-s7-');
    const fx = writeFixtures(root);
    const { ctx, service } = await bootAppService({
      root,
      fx,
      providerBroker: true,
      processHost: true,
      providerConfig: { codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' } },
    });
    const facade = ctx.nativeHosts!.providerV3!;

    const openA = await facade.openOrResume({
      sessionId: 's7-codex-a',
      provider: 'codex',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
    });
    const openB = await facade.openOrResume({
      sessionId: 's7-codex-b',
      provider: 'codex',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
    });

    const markerA = path.join(root, 's7-a.json');
    const turnA = facade.sendTurn({ operationId: 's7-op-a', orderingScope: 's7-codex-a', sessionId: openA.sessionId, text: `HOLD_TURN:${markerA}` });
    const infoA = await waitForFileJson<{ pid: number }>(markerA);
    const serverObs = await inspectWindowsProcess(infoA.pid, undefined, false);
    expect(serverObs.state).toBe('same');
    const serverId = serverObs.identity!;
    verifiedPidsToClean.push(serverId);

    // Start B on the SAME shared server.
    const turnB = facade.sendTurn({ operationId: 's7-op-b', orderingScope: 's7-codex-b', sessionId: openB.sessionId, text: 'DELAY_OK:250' });

    // Stop conversation A's turn -> shared app-server MUST stay alive and B MUST complete!
    const cancelA = await facade.cancelTurn('s7-op-a', { cooperative: true, reason: 'Stop A only' });
    expect(cancelA.cancelled).toBe(true);
    await turnA;
    const resB = await turnB;
    expect(resB.result.state).toBe('finished');
    expect(resB.result.text).toContain(`CODEX_ACT1_OK:${serverId.pid}`);

    const stillUp = await inspectWindowsProcess(serverId.pid, serverId, false);
    expect(stillUp.state).toBe('same');

    // Verify ManagedSessions does NOT write the shared Codex pooled app-server PID into a live conversation's custody.json
    // (C1: ending Conversation A's custody must never be able to kill Conversation B's shared Codex server),
    // AND clean service.stop() with an active Codex turn succeeds cleanly without throwing or marking cleanup-pending (R1).
    const msCodexA = ctx.agents.managed!.create({
      idempotencyKey: 's7-codex-a-create',
      title: 'S7 Codex A',
      provider: 'codex',
      cwd: fx.workDir,
      config: { model: 'gpt-5.4', policy: 'review', trustRuntime: true },
    });
    const msMarkerA = path.join(root, 's7-ms-a.json');
    await ctx.agents.managed!.send(msCodexA.id, { idempotencyKey: 's7-ms-a', text: `HOLD_TURN:${msMarkerA}` });
    await waitForFileJson<{ pid: number }>(msMarkerA);
    const liveCustodyA = ctx.agents.managed!.custody.get(msCodexA.id);
    expect(liveCustodyA?.processes ?? []).toHaveLength(0);

    await facade.closeSession(openA.sessionId);
    await facade.closeSession(openB.sessionId);
    // Clean Quit (`service.stop()`) with an active pooled Codex turn MUST resolve cleanly (no R1 throw) and end the shared server.
    await expect(service.stop()).resolves.toBeUndefined();
    const stopped = ctx.agents.managed!.snapshot(msCodexA.id);
    expect(stopped.session.execution).toBe('interrupted');
    expect(stopped.actions.filter(a => a.kind === 'send')).toMatchObject([
      { stage: 'terminal', delivery: 'acknowledged', terminalResult: { state: 'interrupted' } },
    ]);
    expect(ctx.agents.managed!.custody.get(msCodexA.id)?.state).toBe('released');
    expect(await waitUntilGone(serverId, 8_000)).toBe(true);
  }, 45_000);

  // ---------------------------------------------------------------------------
  // Scenario 8 — Full Quit (window and tray), custody recorded before broker released
  // ---------------------------------------------------------------------------
  it('Scenario 8 (Full Quit): leaves no provider process and records custody before broker shutdown (and desktop Quit paths clear preserveHosts)', async () => {
    const root = mkTemp('act1-s8-');
    const fx = writeFixtures(root);
    const { ctx, service } = await bootAppService({ root, fx, providerBroker: true, processHost: true });
    const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;

    const events: string[] = [];
    const origShutdown = broker.shutdown.bind(broker);
    vi.spyOn(broker, 'shutdown').mockImplementation(async () => {
      events.push('broker.shutdown');
      return origShutdown();
    });
    const origPersist = ctx.agents.managed!.custody.persistUnresolvedForQuit.bind(ctx.agents.managed!.custody);
    vi.spyOn(ctx.agents.managed!.custody, 'persistUnresolvedForQuit').mockImplementation((boot) => {
      events.push('custody.persistUnresolvedForQuit');
      return origPersist(boot);
    });

    // Drive a real in-flight turn through ManagedSessions so quitAndRecordUnresolved() records actual custody
    // (proving C2: recordUnresolvedQuit populates processes + custodyBackend='rust-broker' even after shutdown sets closing=true).
    const marker = path.join(root, 's8-grok.json');
    const session = ctx.agents.managed!.create({
      title: 'S8 Managed Full Quit',
      provider: 'grok',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: true },
    });
    await ctx.agents.managed!.send(session.id, { idempotencyKey: 's8-k1', text: `HOLD_UNTIL_KILL:${marker}` });
    const info = await waitForFileJson<{ pid: number }>(marker);
    const procObs = await inspectWindowsProcess(info.pid, undefined, false);
    expect(procObs.state).toBe('same');
    const procId = procObs.identity!;
    verifiedPidsToClean.push(procId);

    // Prevent shutdown()'s cooperative close from clearing the handle before recordUnresolvedQuit() runs,
    // simulating an unresolved turn at Quit so we verify the actual custody.json payload written before broker shutdown.
    const origTerminateTree = broker.terminateTree.bind(broker);
    let blockQuitStop = true;
    vi.spyOn(broker, 'terminateTree').mockImplementation(async (key, options) => {
      if (blockQuitStop) return { result: 'remaining', remaining: 1 };
      return origTerminateTree(key, options);
    });

    // Full Quit with unresolved custody recording -> custody persisted BEFORE broker shutdown, and broker shutdown ends job!
    const quitPromise = service.quitAndRecordUnresolved();
    // Once custody is persisted, allow broker shutdown to finish cleanly.
    const persistDeadline = Date.now() + 15_000;
    while (!events.includes('custody.persistUnresolvedForQuit') && Date.now() < persistDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    blockQuitStop = false;
    await quitPromise;

    expect(events.indexOf('custody.persistUnresolvedForQuit')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('broker.shutdown')).toBeGreaterThan(events.indexOf('custody.persistUnresolvedForQuit'));
    const savedCustody = ctx.agents.managed!.custody.get(session.id);
    expect(savedCustody?.custodyBackend).toBe('rust-broker');
    expect(savedCustody?.processes.some((p) => p.pid === procId.pid && p.createdAt === procId.createdAt)).toBe(true);
    expect(await waitUntilGone(procId, 8_000)).toBe(true);

    // Verify desktop/main.ts window Quit and tray Quit both clear preserveHosts and funnel through app.quit().
    const desktopMain = fs.readFileSync(path.resolve(process.cwd(), 'desktop', 'main.ts'), 'utf8');
    expect(desktopMain).toContain("label: 'Quit', accelerator: 'Ctrl+Q', click: () => { preserveHosts.clear(); app.quit(); }");
    expect(desktopMain).toContain("label: 'Quit', click: () => { preserveHosts.clear(); app.quit(); }");
    expect(desktopMain).toContain("if (mode === 'quit') { preserveHosts.clear(); app.quit(); return; }");
  }, 45_000);

  // ---------------------------------------------------------------------------
  // Scenario 9 — Main service killed outright: broker & provider end with job
  // ---------------------------------------------------------------------------
  it('Scenario 9 (Main service killed outright): killing service PID with taskkill /F /PID (no /T) ends both broker and provider process', async () => {
    const root = mkTemp('act1-s9-');
    const fx = writeFixtures(root);
    const readyFile = path.join(root, 's9-ready.json');
    const childDriver = path.join(root, 's9-service-child.mjs');
    const repoRoot = process.cwd();
    const tsxImport = pathToFileURL(path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs')).href;

    fs.writeFileSync(
      childDriver,
      `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const repo = ${JSON.stringify(repoRoot)};
const root = ${JSON.stringify(root)};
const readyFile = ${JSON.stringify(readyFile)};
const acpBin = ${JSON.stringify(fx.acpBin)};
const workDir = ${JSON.stringify(fx.workDir)};
const dataDir = ${JSON.stringify(fx.dataDir)};
const vaultDir = ${JSON.stringify(fx.vaultDir)};
const { loadConfig } = await import(pathToFileURL(path.join(repo, 'server', 'config.ts')).href);
const { createContext } = await import(pathToFileURL(path.join(repo, 'server', 'app.ts')).href);
const { startServer } = await import(pathToFileURL(path.join(repo, 'server', 'start.ts')).href);
const { buildGrokHelpChecks } = await import(pathToFileURL(path.join(repo, 'server', 'providers', 'v3', 'index.ts')).href);
const port = ${await allocateFreePort()};
const clientDevPort = ${await allocateFreePort()};
const cfg = loadConfig({
  host: '127.0.0.1', port, clientDevPort, dataDir, vaultPath: vaultDir,
  indexesDir: path.join(root, 'indexes'),
  paths: {
    localDir: path.join(root, 'local'), worktrees: path.join(root, 'worktrees'),
    attachments: path.join(root, 'attachments'), backups: path.join(root, 'backups'),
    gateway: path.join(root, 'mcp'), updateMarker: path.join(root, 'updating.json'),
    issuesInbox: path.join(root, 'issues-inbox'),
  },
}, { ownerOnlyData: false });
let ctx;
await startServer({
  config: cfg,
  seedReal: false,
  discoverVault: false,
  nativeHostFlags: { processHost: true, providerV3: true, providerBroker: true },
  nativeHostsOptions: {
    installChannel: 'v2',
    defaultV3DriversOptions: {
      grok: {
        bin: acpBin,
        grokHelpProbe: {
          probe: async () => ({
            version: '1.0.70',
            checks: buildGrokHelpChecks('1.0.70', ${JSON.stringify(GROK_VALID_ROOT_HELP)}, ${JSON.stringify(GROK_VALID_AGENT_HELP)}),
          }),
        },
      },
    },
  },
  contextFactory: (c, o) => { ctx = createContext(c, o); return ctx; },
});
const facade = ctx.nativeHosts.providerV3;
const broker = ctx.nativeHosts.processHost;
const marker = path.join(root, 's9-provider.json');
const opened = await facade.openOrResume({
  sessionId: 's9-grok', provider: 'grok', visibility: 'durable', confinement: 'standard-local',
  cwd: workDir, config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
});
void facade.sendTurn({ operationId: 's9-op-1', orderingScope: 's9-grok', sessionId: opened.sessionId, text: 'HOLD_UNTIL_KILL:' + marker });
while (!fs.existsSync(marker)) await new Promise((r) => setTimeout(r, 30));
const prov = JSON.parse(fs.readFileSync(marker, 'utf8'));
fs.writeFileSync(readyFile, JSON.stringify({ servicePid: process.pid, brokerPid: broker.brokerPid, providerPid: prov.pid }));
setInterval(() => {}, 60000);
`,
      'utf8',
    );

    const svcChild = childProcess.spawn(process.execPath, ['--import', tsxImport, childDriver], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const info = await waitForFileJson<{ servicePid: number; brokerPid: number; providerPid: number }>(readyFile, 25_000);
    const svcObs = await inspectWindowsProcess(info.servicePid, undefined, false);
    const brokerObs = await inspectWindowsProcess(info.brokerPid, undefined, false);
    const provObs = await inspectWindowsProcess(info.providerPid, undefined, false);
    expect(svcObs.state).toBe('same');
    expect(brokerObs.state).toBe('same');
    expect(provObs.state).toBe('same');
    verifiedPidsToClean.push(svcObs.identity!, brokerObs.identity!, provObs.identity!);

    // Kill ONLY the main service PID outright (NO /T flag!) using System32 taskkill.
    const tk = childProcess.spawnSync('C:\\Windows\\System32\\taskkill.exe', ['/F', '/PID', String(info.servicePid)], {
      windowsHide: true,
      encoding: 'utf8',
    });
    expect(tk.status).toBe(0);
    await new Promise<void>((resolve) => {
      if (svcChild.exitCode !== null) { resolve(); return; }
      svcChild.once('exit', () => resolve());
    });

    // Both broker and provider MUST be gone (killed by kernel lifetime job)!
    expect(await waitUntilGone(brokerObs.identity!, 10_000), 'broker must exit when service is killed').toBe(true);
    expect(await waitUntilGone(provObs.identity!, 10_000), 'provider must die with lifetime job').toBe(true);
  }, 60_000);

  // ---------------------------------------------------------------------------
  // Scenario 10 — Broker binary missing or reports itself unverified
  // ---------------------------------------------------------------------------
  it('Scenario 10 (Missing or unverified broker): falls back to PowerShell helper, turn works, System says fallback and why, never owned by both', async () => {
    // 10a. Missing binary
    {
      const root = mkTemp('act1-s10a-');
      const fx = writeFixtures(root);
      const { ctx, fetchStatus, service } = await bootAppService({
        root,
        fx,
        providerBroker: true,
        processHost: true,
        processHostOptions: {
          rustBroker: { binaryPath: path.join(root, 'does-not-exist-broker.exe') },
        },
      });
      const psSpy = vi.spyOn(runtimeJobs, 'startRuntime');
      const facade = ctx.nativeHosts!.providerV3!;
      const opened = await facade.openOrResume({
        sessionId: 's10a-grok',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      const res = await facade.sendTurn({ operationId: 's10a-op', orderingScope: 's10a-grok', sessionId: opened.sessionId, text: 'hello-missing' });
      expect(res.result.state).toBe('finished');
      expect(psSpy).toHaveBeenCalled();

      const st = await fetchStatus();
      expect(st.providerBroker.enabled).toBe(true);
      expect(st.providerBroker.active).toBe(false);
      expect(st.providerBroker.routing).toBe('fallback');
      expect(st.providerBroker.fallbackReason).toBeTruthy();
      expect(st.providerBroker.fallbackReason).not.toMatch(/[A-Za-z]:\\/);
      const row = st.tracks.find((t) => t.id === 'provider-broker');
      expect(row?.state).toBe('fallback');
      expect(row?.detail).toBeTruthy();
      expect(row?.detail).not.toMatch(/[A-Za-z]:\\/);
      await service.stop();
    }

    // 10b. Real broker binary reporting serviceVerified === false
    {
      const root = mkTemp('act1-s10b-');
      const fx = writeFixtures(root);
      const { ctx, fetchStatus, service } = await bootAppService({
        root,
        fx,
        providerBroker: true,
        processHost: true,
        processHostOptions: {
          rustBroker: { simulateUnverifiedService: true },
        },
      });
      const psSpy = vi.spyOn(runtimeJobs, 'startRuntime');
      const facade = ctx.nativeHosts!.providerV3!;
      const opened = await facade.openOrResume({
        sessionId: 's10b-grok',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      const res = await facade.sendTurn({ operationId: 's10b-op', orderingScope: 's10b-grok', sessionId: opened.sessionId, text: 'hello-unverified' });
      expect(res.result.state).toBe('finished');
      expect(psSpy).toHaveBeenCalled();

      const st = await fetchStatus();
      expect(st.providerBroker.routing).toBe('fallback');
      expect(st.providerBroker.active).toBe(false);
      expect(st.providerBroker.fallbackReason?.toLowerCase()).toContain('serviceverified');
      const row = st.tracks.find((t) => t.id === 'provider-broker');
      expect(row?.state).toBe('fallback');
      expect(row?.detail?.toLowerCase()).toContain('serviceverified');
      await service.stop();
    }
  }, 60_000);

  // ---------------------------------------------------------------------------
  // Scenario 11 — Broker dies mid-turn
  // ---------------------------------------------------------------------------
  it('Scenario 11 (Broker dies mid-turn): turn ends with clear error as unknown/interrupted (not resent); next turn runs cleanly on restarted broker and System says which', async () => {
    const root = mkTemp('act1-s11-');
    const fx = writeFixtures(root);
    const { ctx, fetchStatus } = await bootAppService({ root, fx, providerBroker: true, processHost: true });
    const facade = ctx.nativeHosts!.providerV3!;
    const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;
    const firstBrokerPid = broker.brokerPid;
    expect(firstBrokerPid).toBeGreaterThan(0);

    // Open TWO concurrent sessions (Grok ACP + Codex pooled) so one broker crash proves:
    // (a) both ACP and Codex abort cleanly as unknown/interrupted without auto-resend, and
    // (b) shared ProviderBrokerJobs counts the single crash exactly once (brokerCrashCount === 1).
    const marker = path.join(root, 's11-grok.json');
    const opened = await facade.openOrResume({
      sessionId: 's11-grok-1',
      provider: 'grok',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
    });
    const turnPromise = facade.sendTurn({
      operationId: 's11-op-1',
      orderingScope: 's11-grok-1',
      sessionId: opened.sessionId,
      text: `HOLD_UNTIL_KILL:${marker}`,
    });
    const provInfo = await waitForFileJson<{ pid: number }>(marker);
    const provObs = await inspectWindowsProcess(provInfo.pid, undefined, false);
    expect(provObs.state).toBe('same');
    verifiedPidsToClean.push(provObs.identity!);

    const codexMarker = path.join(root, 's11-codex.json');
    const codexOpened = await facade.openOrResume({
      sessionId: 's11-codex-1',
      provider: 'codex',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
    });
    const codexTurn = facade.sendTurn({
      operationId: 's11-op-codex-1',
      orderingScope: 's11-codex-1',
      sessionId: codexOpened.sessionId,
      text: `HOLD_TURN:${codexMarker}`,
    });
    const codexInfo = await waitForFileJson<{ pid: number }>(codexMarker);
    const codexObs = await inspectWindowsProcess(codexInfo.pid, undefined, false);
    expect(codexObs.state).toBe('same');
    verifiedPidsToClean.push(codexObs.identity!);

    // Kill the live Rust broker right in the middle of both turns!
    broker.killBrokerForTesting();

    const [crashedRes, codexCrashed] = await Promise.all([turnPromise, codexTurn]);
    expect(['unknown', 'interrupted']).toContain(crashedRes.result.state);
    expect(crashedRes.result.error?.toLowerCase()).toMatch(/broker/);
    expect(['unknown', 'interrupted']).toContain(codexCrashed.result.state);
    expect(codexCrashed.result.error?.toLowerCase()).toMatch(/broker/);
    // Not resent automatically: SendLedger keeps entries recorded and blocks silent resend.
    const ledgerEntry = facade.core.ledger.get('s11-op-1');
    expect(ledgerEntry).toBeDefined();
    expect(['unknown', 'interrupted', 'failed']).toContain(ledgerEntry!.status);
    // Provider processes from the dead-broker turns must not linger as orphans.
    expect(await waitUntilGone(provObs.identity!, 10_000)).toBe(true);
    expect(await waitUntilGone(codexObs.identity!, 10_000)).toBe(true);

    // Single shared ProviderBrokerJobs instance -> 1 crash event (not multiplied by session count!).
    const stAfterCrash = await fetchStatus();
    expect(stAfterCrash.providerBroker.brokerCrashCount).toBe(1);

    // Next turns (Grok + Codex) start cleanly on the restarted broker!
    const opened2 = await facade.openOrResume({
      sessionId: 's11-grok-2',
      provider: 'grok',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
    });
    const nextRes = await facade.sendTurn({
      operationId: 's11-op-2',
      orderingScope: 's11-grok-2',
      sessionId: opened2.sessionId,
      text: 'hello-after-crash',
    });
    expect(nextRes.result.state).toBe('finished');
    const codexOpened2 = await facade.openOrResume({
      sessionId: 's11-codex-2',
      provider: 'codex',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
    });
    const codexNext = await facade.sendTurn({
      operationId: 's11-op-codex-2',
      orderingScope: 's11-codex-2',
      sessionId: codexOpened2.sessionId,
      text: 'hello-codex-after-crash',
    });
    expect(codexNext.result.state).toBe('finished');
    expect(broker.brokerPid).toBeGreaterThan(0);
    expect(broker.brokerPid).not.toBe(firstBrokerPid);

    const st = await fetchStatus();
    expect(st.providerBroker.routing).toBe('win32-broker');
    expect(st.providerBroker.active).toBe(true);
    expect(st.providerBroker.restartedAfterCrash).toBe(true);
    expect(st.providerBroker.brokerCrashCount).toBe(1);
    const row = st.tracks.find((t) => t.id === 'provider-broker');
    expect(row?.state).toBe('live-in-v2');
    expect(row?.summary.toLowerCase()).toContain('restarted');

    // Sub-case B: broker crashes mid-turn on Antigravity per-turn AND subsequent restart fails -> status reports fallback immediately, and next turn falls back to PowerShell!
    const agyMarker = path.join(root, 's11-agy.json');
    const agyOpen = await facade.openOrResume({
      sessionId: 's11-agy-1',
      provider: 'antigravity',
      visibility: 'durable',
      confinement: 'project-restricted',
      cwd: fx.workDir,
      config: { model: 'default', policy: 'review', trustRuntime: false },
    });
    const agyTurn = facade.sendTurn({
      operationId: 's11-op-agy-1',
      orderingScope: 's11-agy-1',
      sessionId: agyOpen.sessionId,
      text: `HOLD_UNTIL_KILL:${agyMarker}`,
    });
    const agyInfo = await waitForFileJson<{ pid: number }>(agyMarker);
    const agyObs = await inspectWindowsProcess(agyInfo.pid, undefined, false);
    expect(agyObs.state).toBe('same');
    verifiedPidsToClean.push(agyObs.identity!);

    // Prevent broker restart after this crash to verify immediate fallback status + clean fallback on next turn.
    vi.spyOn(broker, 'ensureStarted').mockRejectedValue(new Error('Simulated broker binary missing after crash'));
    broker.killBrokerForTesting();

    const agyCrashed = await agyTurn;
    expect(['unknown', 'interrupted']).toContain(agyCrashed.result.state);
    expect(agyCrashed.result.error?.toLowerCase()).toMatch(/broker/);
    expect(await waitUntilGone(agyObs.identity!, 10_000)).toBe(true);

    // Even BEFORE a subsequent turn runs, status MUST report fallback (not misleading 'ready') after failed restart!
    const fbDeadline = Date.now() + 5_000;
    let stBeforeNext = await fetchStatus();
    while (stBeforeNext.providerBroker.routing !== 'fallback' && Date.now() < fbDeadline) {
      await new Promise((r) => setTimeout(r, 40));
      stBeforeNext = await fetchStatus();
    }
    expect(stBeforeNext.providerBroker.routing).toBe('fallback');
    expect(stBeforeNext.providerBroker.active).toBe(false);
    expect(stBeforeNext.providerBroker.fallbackReason).toBeTruthy();

    const fbOpen = await facade.openOrResume({
      sessionId: 's11-grok-fb',
      provider: 'grok',
      visibility: 'durable',
      confinement: 'standard-local',
      cwd: fx.workDir,
      config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
    });
    const fbRes = await facade.sendTurn({
      operationId: 's11-op-fb',
      orderingScope: 's11-grok-fb',
      sessionId: fbOpen.sessionId,
      text: 'hello-fallback-after-crash',
    });
    expect(fbRes.result.state).toBe('finished');
    const stFallback = await fetchStatus();
    expect(stFallback.providerBroker.routing).toBe('fallback');
    expect(stFallback.providerBroker.active).toBe(false);
    expect(stFallback.providerBroker.fallbackReason).toBeTruthy();
    expect(stFallback.tracks.find((t) => t.id === 'provider-broker')?.state).toBe('fallback');
  }, 60_000);

  // ---------------------------------------------------------------------------
  // Scenario 12 — Carry-over across switch toggle (OFF->ON and ON->OFF)
  // ---------------------------------------------------------------------------
  it('Scenario 12 (Carry-over): unresolved custody from OFF is reconciled by runtimeJobs when ON, and from ON is reconciled by Rust broker when OFF', async () => {
    const root = mkTemp('act1-s12-');

    // Unrelated process that must NEVER be touched by either reconciliation.
    const unrelated = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    const unObs = await inspectWindowsProcess(unrelated.pid!, undefined, false);
    expect(unObs.state).toBe('same');
    const unrelatedId = unObs.identity!;
    verifiedPidsToClean.push(unrelatedId);

    // 12a. OFF -> ON
    {
      const subRoot = path.join(root, 'off-to-on');
      fs.mkdirSync(subRoot, { recursive: true });
      const subFx = writeFixtures(subRoot);
      const { ctx: ctxOff, service: svcOff } = await bootAppService({ root: subRoot, fx: subFx, providerBroker: false, processHost: false });
      const liveProc = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
      const liveObs = await inspectWindowsProcess(liveProc.pid!, undefined, false);
      const liveId = liveObs.identity!;
      verifiedPidsToClean.push(liveId);

      const session = ctxOff.agents.managed!.create({ title: 'S12 OFF->ON', provider: 'grok', cwd: subFx.workDir, config: { model: 'default', policy: 'review', trustRuntime: true } });
      ctxOff.agents.managed!.custody.reserve(session, 'act-off-1', 'gen-off-1');
      ctxOff.agents.managed!.custody.identified(session.id, 'act-off-1', liveId);
      ctxOff.agents.managed!.custody.submitted(session.id, 'act-off-1');
      ctxOff.agents.managed!.custody.persistUnresolvedForQuit('boot-1');
      await svcOff.stop();

      // Restart with switch ON -> MUST reconcile via runtimeJobs (not Rust broker), ending liveId cleanly!
      const { ctx: ctxOn, service: svcOn } = await bootAppService({ root: subRoot, fx: subFx, providerBroker: true, processHost: true });
      const psInspectSpy = vi.spyOn(runtimeJobs, 'inspect');
      const rustBroker = ctxOn.nativeHosts!.processHost as RustWin32BrokerClient;
      const rustInspectSpy = vi.spyOn(rustBroker, 'inspectPid');

      const rec = ctxOn.agents.managed!.custody.get(session.id)!;
      const ended = await ctxOn.agents.managed!.endCustody(session.id, 'act-off-1', rec.revision, 'end-key-off-1');
      expect(ended.processes[0]!.observed).toBe('gone');
      expect(psInspectSpy).toHaveBeenCalled();
      expect(rustInspectSpy).not.toHaveBeenCalled();
      expect(await waitUntilGone(liveId, 8_000)).toBe(true);
      expect((await inspectWindowsProcess(unrelatedId.pid, unrelatedId, false)).state).toBe('same');
      await svcOn.stop();
    }

    // 12b. ON -> OFF (real ManagedSessions turn stamped organically + extended-length `\\?\` path normalization!)
    {
      const subRoot = path.join(root, 'on-to-off');
      fs.mkdirSync(subRoot, { recursive: true });
      const subFx = writeFixtures(subRoot);
      const { ctx: ctxOn, service: svcOn } = await bootAppService({ root: subRoot, fx: subFx, providerBroker: true, processHost: true });
      // Verify extended-length `\\?\C:\...` path normalization on rust-broker custody reconciliation (M2).
      const liveProc = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
      const liveObs = await inspectWindowsProcess(liveProc.pid!, undefined, false);
      const liveId = liveObs.identity!;
      verifiedPidsToClean.push(liveId);
      const extendedLiveId: OwnedProcessIdentity = {
        ...liveId,
        executable: liveId.executable.startsWith('\\\\?\\') ? liveId.executable : `\\\\?\\${liveId.executable}`,
      };

      const extSession = ctxOn.agents.managed!.create({ idempotencyKey: 's12-ext-create', title: 'S12 ON->OFF extended-path', provider: 'grok', cwd: subFx.workDir, config: { model: 'default', policy: 'review', trustRuntime: true } });
      ctxOn.agents.managed!.custody.reserve(extSession, 'act-on-ext', 'gen-on-ext');
      ctxOn.agents.managed!.custody.identified(extSession.id, 'act-on-ext', extendedLiveId, 'rust-broker');
      ctxOn.agents.managed!.custody.submitted(extSession.id, 'act-on-ext');

      // Also run a real ManagedSessions Grok turn and record it via quitAndRecordUnresolved() so custodyBackend='rust-broker' is stamped organically!
      const turnMarker = path.join(subRoot, 's12-real-grok.json');
      const realSession = ctxOn.agents.managed!.create({ idempotencyKey: 's12-real-create', title: 'S12 ON->OFF real turn', provider: 'grok', cwd: subFx.workDir, config: { model: 'grok-standin', policy: 'review', trustRuntime: true } });
      const realAct = await ctxOn.agents.managed!.send(realSession.id, { idempotencyKey: 's12-real-k1', text: `HOLD_UNTIL_KILL:${turnMarker}` });
      await waitForFileJson<{ pid: number }>(turnMarker);
      const broker = ctxOn.nativeHosts!.processHost as RustWin32BrokerClient;
      const origTT = broker.terminateTree.bind(broker);
      let blockEnd = true;
      vi.spyOn(broker, 'terminateTree').mockImplementation(async (key, options) => {
        if (blockEnd) return { result: 'remaining', remaining: 1 };
        return origTT(key, options);
      });
      const qPromise = svcOn.quitAndRecordUnresolved();
      const qDeadline = Date.now() + 10_000;
      while (!ctxOn.agents.managed!.custody.get(realSession.id)?.detachedAtQuit && Date.now() < qDeadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      blockEnd = false;
      await qPromise;

      // Restart with switch OFF -> idle startup touches NO Rust broker; reconciling BOTH records uses Rust broker (NOT runtimeJobs)!
      const { ctx: ctxOff, service: svcOff } = await bootAppService({ root: subRoot, fx: subFx, providerBroker: false, processHost: false });
      const psInspectSpy = vi.spyOn(runtimeJobs, 'inspect');
      const extRec = ctxOff.agents.managed!.custody.get(extSession.id)!;
      expect(extRec.custodyBackend).toBe('rust-broker');
      const ended = await ctxOff.agents.managed!.endCustody(extSession.id, 'act-on-ext', extRec.revision, 'end-key-on-ext');
      expect(ended.processes[0]!.observed).toBe('gone');

      const realRec = ctxOff.agents.managed!.custody.get(realSession.id)!;
      expect(realRec.custodyBackend).toBe('rust-broker');
      expect(realRec.processes.length).toBeGreaterThanOrEqual(1);
      const endedReal = await ctxOff.agents.managed!.endCustody(realSession.id, realAct.id, realRec.revision, 'end-key-on-real');
      expect(endedReal.processes.every((p) => p.observed === 'gone' || p.observed === 'reused')).toBe(true);

      expect(psInspectSpy).not.toHaveBeenCalled();
      expect(await waitUntilGone(liveId, 8_000)).toBe(true);
      expect((await inspectWindowsProcess(unrelatedId.pid, unrelatedId, false)).state).toBe('same');
      await svcOff.stop();
    }
  }, 90_000);

  // ---------------------------------------------------------------------------
  // Scenario 13 — Foreign / reused PID safety
  // ---------------------------------------------------------------------------
  it('Scenario 13 (Foreign & reused PID): never ends or adopts a process the app did not start, including on PID reuse', async () => {
    const root = mkTemp('act1-s13-');
    const fx = writeFixtures(root);
    const { ctx, service } = await bootAppService({ root, fx, providerBroker: true, processHost: true });
    const jobs = ctx.nativeHosts!.providerBrokerJobs!;

    // Spawn a process through an independent intermediate parent so its PPID !== process.pid (foreign process).
    const foreignMarker = path.join(root, 'foreign.json');
    const launcher = childProcess.spawnSync(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs'); const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { detached: true, stdio: 'ignore', windowsHide: true }); c.unref(); fs.writeFileSync(process.argv[1], JSON.stringify({ pid: c.pid }));`,
        foreignMarker,
      ],
      { windowsHide: true },
    );
    expect(launcher.status).toBe(0);
    const { pid: foreignPid } = JSON.parse(fs.readFileSync(foreignMarker, 'utf8')) as { pid: number };
    const foreignObs = await inspectWindowsProcess(foreignPid, undefined, false);
    expect(foreignObs.state).toBe('same');
    const foreignId = foreignObs.identity!;
    verifiedPidsToClean.push(foreignId);

    // 1. own() on non-child foreign process MUST be refused!
    const owned = await jobs.own('s13-foreign', foreignId.pid, foreignId.executable);
    expect(owned).toBeUndefined();

    // 2. PID-reuse simulation via ManagedSessions.endCustody (app path) AND ProviderBrokerJobs directly!
    const staleId: OwnedProcessIdentity = {
      pid: foreignId.pid,
      createdAt: String(BigInt(foreignId.createdAt) - 50_000_000n),
      executable: foreignId.executable,
    };
    const reusedObs = await jobs.inspect(foreignId.pid, staleId, true);
    expect(reusedObs?.state).toBe('reused');
    const endRes = await jobs.end(undefined, staleId, false);
    expect(endRes).toBe('reused');

    const sess = ctx.agents.managed!.create({ title: 'S13 reused PID', provider: 'grok', cwd: fx.workDir, config: { model: 'default', policy: 'review', trustRuntime: true } });
    ctx.agents.managed!.custody.reserve(sess, 'act-s13', 'gen-s13');
    ctx.agents.managed!.custody.identified(sess.id, 'act-s13', staleId, 'rust-broker');
    ctx.agents.managed!.custody.submitted(sess.id, 'act-s13');
    ctx.agents.managed!.custody.persistUnresolvedForQuit('boot-s13');
    const s13Rec = ctx.agents.managed!.custody.get(sess.id)!;
    const endedStale = await ctx.agents.managed!.endCustody(sess.id, 'act-s13', s13Rec.revision, 'end-s13');
    expect(endedStale.processes[0]!.observed).toBe('reused');

    // 3. Wrong executable path with real createdAt -> also 'reused'!
    const wrongExeId: OwnedProcessIdentity = {
      pid: foreignId.pid,
      createdAt: foreignId.createdAt,
      executable: 'C:\\Windows\\System32\\cmd.exe',
    };
    const wrongExeObs = await jobs.inspect(foreignId.pid, wrongExeId, true);
    expect(wrongExeObs?.state).toBe('reused');

    // Foreign process MUST still be alive!
    const stillAlive = await inspectWindowsProcess(foreignId.pid, foreignId, false);
    expect(stillAlive.state).toBe('same');
    await service.stop();
  }, 45_000);

  // ---------------------------------------------------------------------------
  // Scenario 14 — Warm send-to-running observation (no timing bar; Section 8 Item 9)
  // ---------------------------------------------------------------------------
  it('Scenario 14 (Warm latency observation): logs warm send-to-provider-running medians with broker OFF vs ON (no timing bar)', async () => {
    // Keep ONE booted service per mode (never tearing down runtimeJobs between iterations) so both the
    // PowerShell helper (OFF) and the Rust Win32 broker (ON) are genuinely warm across all timed samples.
    const rootOff = mkTemp('act1-s14-off-');
    const fxOff = writeFixtures(rootOff);
    const svcOff = await bootAppService({ root: rootOff, fx: fxOff, providerBroker: false, processHost: false });
    const facadeOff = svcOff.ctx.nativeHosts!.providerV3!;
    const openOff = await facadeOff.openOrResume({
      sessionId: 'bench-off',
      provider: 'antigravity',
      visibility: 'durable',
      confinement: 'project-restricted',
      cwd: fxOff.workDir,
      config: { model: 'default', policy: 'review', trustRuntime: false },
    });

    const rootOn = mkTemp('act1-s14-on-');
    const fxOn = writeFixtures(rootOn);
    const svcOn = await bootAppService({ root: rootOn, fx: fxOn, providerBroker: true, processHost: true });
    const facadeOn = svcOn.ctx.nativeHosts!.providerV3!;
    const openOn = await facadeOn.openOrResume({
      sessionId: 'bench-on',
      provider: 'antigravity',
      visibility: 'durable',
      confinement: 'project-restricted',
      cwd: fxOn.workDir,
      config: { model: 'default', policy: 'review', trustRuntime: false },
    });

    // Warm up BOTH backends (2 turns each) on these exact live services before collecting samples.
    for (let w = 0; w < 2; w += 1) {
      const warmOff = await facadeOff.sendTurn({ operationId: `s14-warm-off-${w}`, orderingScope: 'bench-off', sessionId: openOff.sessionId, text: 'PING_BENCH' });
      expect(warmOff.result.state).toBe('finished');
      const warmOn = await facadeOn.sendTurn({ operationId: `s14-warm-on-${w}`, orderingScope: 'bench-on', sessionId: openOn.sessionId, text: 'PING_BENCH' });
      expect(warmOn.result.state).toBe('finished');
    }

    const sampleOne = async (
      facade: typeof facadeOff,
      sessionId: string,
      opId: string,
    ): Promise<{ readonly runMs: number; readonly finishMs: number }> => {
      const t0Epoch = performance.timeOrigin + performance.now();
      const t0 = performance.now();
      const res = await facade.sendTurn({ operationId: opId, orderingScope: sessionId, sessionId, text: 'PING_BENCH' });
      const finishMs = performance.now() - t0;
      expect(res.result.state).toBe('finished');
      const m = /AGY_BENCH:([0-9.]+)/.exec(res.result.text ?? '');
      expect(m, `expected AGY_BENCH timestamp in '${String(res.result.text)}'`).not.toBeNull();
      const runMs = Math.max(0, Number(m![1]) - t0Epoch);
      return { runMs, finishMs };
    };

    const iterations = 15;
    const offRun: number[] = [];
    const onRun: number[] = [];
    const offFinish: number[] = [];
    const onFinish: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      if (i % 2 === 0) {
        const sOff = await sampleOne(facadeOff, openOff.sessionId, `s14-off-${i}`);
        offRun.push(sOff.runMs);
        offFinish.push(sOff.finishMs);
        const sOn = await sampleOne(facadeOn, openOn.sessionId, `s14-on-${i}`);
        onRun.push(sOn.runMs);
        onFinish.push(sOn.finishMs);
      } else {
        const sOn = await sampleOne(facadeOn, openOn.sessionId, `s14-on-${i}`);
        onRun.push(sOn.runMs);
        onFinish.push(sOn.finishMs);
        const sOff = await sampleOne(facadeOff, openOff.sessionId, `s14-off-${i}`);
        offRun.push(sOff.runMs);
        offFinish.push(sOff.finishMs);
      }
    }

    await svcOff.service.stop();
    await svcOn.service.stop();

    const median = (arr: number[]) => {
      const s = [...arr].sort((a, b) => a - b);
      const m = Math.floor(s.length / 2);
      return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
    };
    const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;
    const offRunP50 = median(offRun);
    const onRunP50 = median(onRun);
    const runDeltaPct = offRunP50 > 0 ? ((onRunP50 - offRunP50) / offRunP50) * 100 : 0;
    const offFinP50 = median(offFinish);
    const onFinP50 = median(onFinish);
    const finDeltaPct = offFinP50 > 0 ? ((onFinP50 - offFinP50) / offFinP50) * 100 : 0;

    console.info(
      `[Activation 1 Scenario 14 warm send-to-running] iterations=${iterations} OFF p50=${offRunP50.toFixed(1)}ms mean=${mean(offRun).toFixed(1)}ms min=${Math.min(...offRun).toFixed(1)}ms max=${Math.max(...offRun).toFixed(1)}ms | ON p50=${onRunP50.toFixed(1)}ms mean=${mean(onRun).toFixed(1)}ms min=${Math.min(...onRun).toFixed(1)}ms max=${Math.max(...onRun).toFixed(1)}ms | delta=${runDeltaPct.toFixed(1)}%`,
    );
    console.info(
      `[Activation 1 Scenario 14 warm send-to-finished] iterations=${iterations} OFF p50=${offFinP50.toFixed(1)}ms mean=${mean(offFinish).toFixed(1)}ms min=${Math.min(...offFinish).toFixed(1)}ms max=${Math.max(...offFinish).toFixed(1)}ms | ON p50=${onFinP50.toFixed(1)}ms mean=${mean(onFinish).toFixed(1)}ms min=${Math.min(...onFinish).toFixed(1)}ms max=${Math.max(...onFinish).toFixed(1)}ms | delta=${finDeltaPct.toFixed(1)}%`,
    );
    expect(Number.isFinite(offRunP50) && offRunP50 > 0).toBe(true);
    expect(Number.isFinite(onRunP50) && onRunP50 > 0).toBe(true);
  }, 120_000);

  // ---------------------------------------------------------------------------
  // Scenario 15 — Codex sandbox file-helper cleanup (reapAbandonedHelpers)
  // ---------------------------------------------------------------------------
  it('Scenario 15 (Codex sandbox helper cleanup): with broker ON, stranded fs-helper is reaped with zero blockers (matching OFF), and non-helpers are never ended', async () => {
    const cscPath = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    expect(fs.existsSync(cscPath), `expected csc.exe at ${cscPath}`).toBe(true);

    const compileFakeCodex = (dir: string): string => {
      const csPath = path.join(dir, 'fake-codex.cs');
      const exePath = path.join(dir, 'fake-codex.exe');
      const csSource = [
        'using System;',
        'using System.Diagnostics;',
        'using System.IO;',
        'using System.Text.RegularExpressions;',
        'using System.Threading;',
        'public static class FakeCodex {',
        '  static void Spawn(string exe, string argLine) {',
        '    var psi = new ProcessStartInfo(exe, argLine) {',
        '      UseShellExecute = false,',
        '      CreateNoWindow = true,',
        '      WorkingDirectory = Environment.CurrentDirectory,',
        '    };',
        '    Process.Start(psi);',
        '  }',
        '  static int Main(string[] args) {',
        '    string self = Process.GetCurrentProcess().MainModule.FileName;',
        '    string cwd = Environment.CurrentDirectory;',
        '    if (args.Length == 1 && args[0] == "--codex-run-as-fs-helper") {',
        '      File.WriteAllText(Path.Combine(cwd, "fs-helper.pid"), Process.GetCurrentProcess().Id.ToString());',
        '      Thread.Sleep(60000);',
        '      return 0;',
        '    }',
        '    if (args.Length == 2 && args[0] == "--codex-run-as-fs-helper" && args[1] == "--extra") {',
        '      File.WriteAllText(Path.Combine(cwd, "extra-arg.pid"), Process.GetCurrentProcess().Id.ToString());',
        '      Thread.Sleep(60000);',
        '      return 0;',
        '    }',
        '    if (args.Length == 1 && args[0] == "--not-a-helper") {',
        '      File.WriteAllText(Path.Combine(cwd, "not-helper.pid"), Process.GetCurrentProcess().Id.ToString());',
        '      Thread.Sleep(60000);',
        '      return 0;',
        '    }',
        '    if (args.Length == 2 && args[0] == "--__codex-windows-mxc" && args[1] == "hold") {',
        '      File.WriteAllText(Path.Combine(cwd, "mxc-live.pid"), Process.GetCurrentProcess().Id.ToString());',
        '      Thread.Sleep(60000);',
        '      return 0;',
        '    }',
        '    if (args.Length == 2 && args[0] == "--__codex-windows-mxc" && args[1] == "strand") {',
        '      Spawn(self, "--codex-run-as-fs-helper");',
        '      return 0;',
        '    }',
        '    if (args.Length == 2 && args[0] == "--__codex-windows-mxc" && args[1] == "strand-mixed") {',
        '      Spawn(self, "--codex-run-as-fs-helper");',
        '      Spawn(self, "--not-a-helper");',
        '      Spawn(self, "--codex-run-as-fs-helper --extra");',
        '      Spawn(self, "--__codex-windows-mxc hold");',
        '      return 0;',
        '    }',
        '    int turnSeq = 0;',
        '    string line;',
        '    while ((line = Console.ReadLine()) != null) {',
        '      line = line.Trim();',
        '      if (line.Length == 0) continue;',
        '      var idMatch = Regex.Match(line, "\\"id\\"\\\\s*:\\\\s*(\\\\d+)");',
        '      string idText = idMatch.Success ? idMatch.Groups[1].Value : "0";',
        '      if (line.Contains("\\"initialize\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"userAgent\\":\\"codex-app-server/0.167.0 (Windows)\\"}}");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"config/read\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"config\\":{\\"mcp_servers\\":{},\\"windows\\":{\\"sandbox\\":\\"mxc\\"},\\"default_permissions\\":\\"agentic-os-project\\",\\"permissions\\":{\\"agentic-os-project\\":{\\"filesystem\\":{\\":minimal\\":\\"read\\",\\":project_roots\\":\\"read\\"},\\"network\\":{\\"enabled\\":false}}}}}}");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"account/read\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"requiresOpenaiAuth\\":true,\\"account\\":{\\"type\\":\\"chatgpt\\",\\"planType\\":\\"pro\\"}}}");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"model/list\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"data\\":[{\\"model\\":\\"gpt-5.4\\",\\"id\\":\\"gpt-5.4\\"}]} }");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"hooks/list\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"data\\":[{\\"cwd\\":\\"" + Environment.CurrentDirectory.Replace("\\\\", "\\\\\\\\") + "\\",\\"hooks\\":[],\\"errors\\":[],\\"warnings\\":[]}]} }");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"skills/list\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"data\\":[{\\"cwd\\":\\"" + Environment.CurrentDirectory.Replace("\\\\", "\\\\\\\\") + "\\",\\"skills\\":[],\\"errors\\":[]}]} }");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"plugin/installed\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"marketplaces\\":[],\\"marketplaceLoadErrors\\":[]} }");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"app/installed\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"apps\\":[]} }");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"experimentalFeature/list\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"data\\":[{\\"name\\":\\"multi_agent\\",\\"enabled\\":false}]} }");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"mcpServerStatus/list\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"data\\":[],\\"nextCursor\\":null}}");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"thread/name/set\\"") || line.Contains("\\"thread/unsubscribe\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"ok\\":true}}");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"thread/start\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"thread\\":{\\"id\\":\\"source-15\\",\\"historyMode\\":\\"paginated\\",\\"ephemeral\\":false,\\"turns\\":[],\\"threadSource\\":\\"lattice_aspect\\"},\\"activePermissionProfile\\":{\\"id\\":\\"agentic-os-project\\"},\\"approvalPolicy\\":\\"on-request\\",\\"approvalsReviewer\\":\\"user\\",\\"sandbox\\":{\\"type\\":\\"readOnly\\",\\"networkAccess\\":false},\\"model\\":\\"gpt-5.4\\",\\"modelProvider\\":\\"openai\\"}}");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"thread/fork\\"") || line.Contains("\\"thread/resume\\"")) {',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"thread\\":{\\"id\\":\\"01a09001-1111-7222-8333-000000000015\\",\\"historyMode\\":\\"paginated\\",\\"ephemeral\\":false,\\"forkedFromId\\":\\"source-15\\",\\"attachedToThreadId\\":\\"source-15\\"},\\"activePermissionProfile\\":{\\"id\\":\\"agentic-os-project\\"},\\"approvalPolicy\\":\\"on-request\\",\\"approvalsReviewer\\":\\"user\\",\\"sandbox\\":{\\"type\\":\\"readOnly\\",\\"networkAccess\\":false},\\"model\\":\\"gpt-5.4\\",\\"modelProvider\\":\\"openai\\"}}");',
        '        Console.Out.Flush();',
        '      } else if (line.Contains("\\"turn/start\\"")) {',
        '        turnSeq++;',
        '        string mode = line.Contains("STRAND_MIXED") ? "strand-mixed" : (line.Contains("STRAND_HELPER") ? "strand" : "");',
        '        if (mode.Length > 0) {',
        '          var psi = new ProcessStartInfo(self, "--__codex-windows-mxc " + mode) {',
        '            UseShellExecute = false,',
        '            CreateNoWindow = true,',
        '            WorkingDirectory = cwd,',
        '          };',
        '          var launcher = Process.Start(psi);',
        '          if (launcher != null) launcher.WaitForExit(10000);',
        '        }',
        '        string turnId = "turn-s15-" + turnSeq;',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"id\\":" + idText + ",\\"result\\":{\\"turn\\":{\\"id\\":\\"" + turnId + "\\"}}}");',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"item/agentMessage/delta\\",\\"params\\":{\\"threadId\\":\\"01a09001-1111-7222-8333-000000000015\\",\\"turnId\\":\\"" + turnId + "\\",\\"itemId\\":\\"item-" + turnSeq + "\\",\\"delta\\":\\"CODEX_S15_OK:" + Process.GetCurrentProcess().Id + "\\"}}");',
        '        Console.WriteLine("{\\"jsonrpc\\":\\"2.0\\",\\"method\\":\\"turn/completed\\",\\"params\\":{\\"threadId\\":\\"01a09001-1111-7222-8333-000000000015\\",\\"turn\\":{\\"id\\":\\"" + turnId + "\\",\\"status\\":\\"completed\\"}}}");',
        '        Console.Out.Flush();',
        '      }',
        '    }',
        '    string pidFile = Path.Combine(cwd, "fs-helper.pid");',
        '    if (File.Exists(pidFile)) {',
        '      try {',
        '        int hpid = int.Parse(File.ReadAllText(pidFile).Trim());',
        '        var hp = Process.GetProcessById(hpid);',
        '        hp.WaitForExit(15000);',
        '      } catch { }',
        '    }',
        '    return 0;',
        '  }',
        '}',
      ].join('\r\n');
      fs.writeFileSync(csPath, csSource, 'utf8');
      const res = childProcess.spawnSync(cscPath, ['/nologo', '/optimize+', '/target:exe', `/out:${exePath}`, csPath], {
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(res.status, `csc failed: ${res.stdout}\n${res.stderr}`).toBe(0);
      return exePath;
    };

    const waitPidFile = async (filePath: string, timeoutMs = 10_000): Promise<OwnedProcessIdentity> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(filePath)) {
          const raw = fs.readFileSync(filePath, 'utf8').trim();
          const pid = Number(raw);
          if (Number.isInteger(pid) && pid > 0) {
            const obs = await inspectWindowsProcess(pid, undefined, false);
            if (obs.state === 'same' && obs.identity) {
              verifiedPidsToClean.push(obs.identity);
              return obs.identity;
            }
          }
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for PID file: ${filePath}`);
    };

    const exeDir = mkTemp('act1-s15-bin-');
    const fakeCodexExe = compileFakeCodex(exeDir);
    const fakeCodexBin = { path: fakeCodexExe, needsShell: false };
    const passingRestrictedProbe = async () => ({
      ok: true,
      at: new Date().toISOString(),
      detail: 'stand-in restricted probe ok',
      checks: [],
    });

    // 15a. Switch OFF baseline: Codex strands fs-helper, runtimeJobs classifies role='fs-helper' and reapAbandonedHelpers ends it with 0 blockers.
    {
      const root = mkTemp('act1-s15-off-');
      const fx = writeFixtures(root);
      let offKey = '';
      const origStart = runtimeJobs.startRuntime.bind(runtimeJobs);
      const startSpy = vi.spyOn(runtimeJobs, 'startRuntime').mockImplementation((key, req, onExit, watch, timeoutMs) => {
        if (key.startsWith('codex-pool:')) offKey = key;
        return origStart(key, req, onExit, watch, timeoutMs);
      });
      const { ctx, service } = await bootAppService({
        root,
        fx,
        providerBroker: false,
        processHost: false,
        providerConfig: { codexBinary: fakeCodexExe, codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' } },
        extraDriverOptions: { codex: { confinedSetup: fixtureSetup, binary: fakeCodexBin, schemaValidator: async () => ({ version: '0.167.0', gaps: [] }), restrictedProbeRunner: passingRestrictedProbe } },
      });
      const facade = ctx.nativeHosts!.providerV3!;
      const opened = await facade.openOrResume({
        sessionId: 's15-off',
        provider: 'codex',
        visibility: 'durable',
        confinement: 'project-restricted',
        cwd: fx.workDir,
        config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
      });
      const turn = await facade.sendTurn({ operationId: 's15-off-op', orderingScope: 's15-off', sessionId: opened.sessionId, text: 'STRAND_HELPER' });
      expect(turn.result.state, JSON.stringify(turn.result)).toBe('finished');
      const helperId = await waitPidFile(path.join(fx.workDir, 'fs-helper.pid'));
      expect(offKey).toMatch(/^codex-pool:/);
      const snap = await runtimeJobs.members(offKey);
      const member = snap.members.find((m) => m.pid === helperId.pid && m.createdAt === helperId.createdAt);
      expect(member?.role).toBe('fs-helper');
      expect(member?.parentAlive).toBe(false);

      await facade.closeSession(opened.sessionId);
      await facade.dispose();
      expect(await waitUntilGone(helperId, 10_000)).toBe(true);
      expect((await runtimeJobs.members(offKey)).attached).toBe(false);
      expect(facade.getOwnedProcesses(opened.sessionId)).toEqual([]);
      startSpy.mockRestore();
      await service.stop();
    }

    // 15b. Switch ON, stranded fs-helper only: broker classifies role='fs-helper', facade.dispose() -> owner.close() ->
    //      reapAbandonedHelpers reaps helper via endMember(requireHelper=true) with 0 blockers and WITHOUT terminateTree!
    {
      const root = mkTemp('act1-s15-on-');
      const fx = writeFixtures(root);
      const { ctx, service } = await bootAppService({
        root,
        fx,
        providerBroker: true,
        processHost: true,
        providerConfig: { codexBinary: fakeCodexExe, codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' } },
        extraDriverOptions: { codex: { confinedSetup: fixtureSetup, binary: fakeCodexBin, schemaValidator: async () => ({ version: '0.167.0', gaps: [] }), restrictedProbeRunner: passingRestrictedProbe } },
      });
      const facade = ctx.nativeHosts!.providerV3!;
      const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;
      const pbJobs = ctx.nativeHosts!.providerBrokerJobs!;

      let onKey = '';
      const origSpawn = broker.startRuntimeStreamed.bind(broker);
      vi.spyOn(broker, 'startRuntimeStreamed').mockImplementation((key, req, onExit, watch, timeoutMs) => {
        if (key.startsWith('codex-pool:')) onKey = key;
        return origSpawn(key, req, onExit, watch, timeoutMs);
      });
      const endMemberSpy = vi.spyOn(broker, 'endMember');
      const terminateTreeSpy = vi.spyOn(broker, 'terminateTree');

      const opened = await facade.openOrResume({
        sessionId: 's15-on',
        provider: 'codex',
        visibility: 'durable',
        confinement: 'project-restricted',
        cwd: fx.workDir,
        config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
      });
      const turn = await facade.sendTurn({ operationId: 's15-on-op', orderingScope: 's15-on', sessionId: opened.sessionId, text: 'STRAND_HELPER' });
      expect(turn.result.state, JSON.stringify(turn.result)).toBe('finished');
      const helperId = await waitPidFile(path.join(fx.workDir, 'fs-helper.pid'));
      expect(onKey).toMatch(/^codex-pool:/);

      const snap = await pbJobs.members(onKey);
      const member = snap.members.find((m) => m.pid === helperId.pid && m.createdAt === helperId.createdAt);
      expect(member?.role).toBe('fs-helper');
      expect(member?.parentAlive).toBe(false);

      await facade.closeSession(opened.sessionId);
      await facade.dispose();
      expect(await waitUntilGone(helperId, 10_000)).toBe(true);
      expect((await pbJobs.members(onKey)).attached).toBe(false);
      expect(facade.getOwnedProcesses(opened.sessionId)).toEqual([]);
      expect(endMemberSpy).toHaveBeenCalledWith(
        onKey,
        expect.objectContaining({ pid: helperId.pid }),
        true,
      );
      expect(await endMemberSpy.mock.results[0]?.value).toBe('gone');
      expect(terminateTreeSpy).not.toHaveBeenCalled();
      await service.stop();
    }

    // 15c. Switch ON, mixed job: ONLY fs-helper is ended; --not-a-helper, --codex-run-as-fs-helper --extra (argc=3),
    //      and live --__codex-windows-mxc launcher are recorded as blockers and NEVER ended (even by direct requireHelper=true).
    {
      const root = mkTemp('act1-s15-mixed-');
      const fx = writeFixtures(root);
      const { ctx, service } = await bootAppService({
        root,
        fx,
        providerBroker: true,
        processHost: true,
        providerConfig: { codexBinary: fakeCodexExe, codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' } },
        extraDriverOptions: { codex: { confinedSetup: fixtureSetup, binary: fakeCodexBin, schemaValidator: async () => ({ version: '0.167.0', gaps: [] }), restrictedProbeRunner: passingRestrictedProbe } },
      });
      const facade = ctx.nativeHosts!.providerV3!;
      const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;
      const pbJobs = ctx.nativeHosts!.providerBrokerJobs!;

      let mixedKey = '';
      const origSpawn = broker.startRuntimeStreamed.bind(broker);
      vi.spyOn(broker, 'startRuntimeStreamed').mockImplementation((key, req, onExit, watch, timeoutMs) => {
        if (key.startsWith('codex-pool:')) mixedKey = key;
        return origSpawn(key, req, onExit, watch, timeoutMs);
      });

      const opened = await facade.openOrResume({
        sessionId: 's15-mixed',
        provider: 'codex',
        visibility: 'durable',
        confinement: 'project-restricted',
        cwd: fx.workDir,
        config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
      });
      const turn = await facade.sendTurn({ operationId: 's15-mixed-op', orderingScope: 's15-mixed', sessionId: opened.sessionId, text: 'STRAND_MIXED' });
      expect(turn.result.state, JSON.stringify(turn.result)).toBe('finished');
      const [helperId, notHelperId, extraArgId, mxcLiveId] = await Promise.all([
        waitPidFile(path.join(fx.workDir, 'fs-helper.pid')),
        waitPidFile(path.join(fx.workDir, 'not-helper.pid')),
        waitPidFile(path.join(fx.workDir, 'extra-arg.pid')),
        waitPidFile(path.join(fx.workDir, 'mxc-live.pid')),
      ]);
      const runtimeId = facade.getOwnedProcesses(opened.sessionId)[0]!;
      expect(runtimeId).toBeDefined();

      const snap = await pbJobs.members(mixedKey);
      expect(snap.members.find((m) => m.pid === helperId.pid)?.role).toBe('fs-helper');
      expect(snap.members.find((m) => m.pid === notHelperId.pid)?.role).toBe('other');
      expect(snap.members.find((m) => m.pid === extraArgId.pid)?.role).toBe('other');
      expect(snap.members.find((m) => m.pid === mxcLiveId.pid)?.role).toBe('mxc-launcher');

      await new Promise((r) => setTimeout(r, 250));
      const reaped = await reapAbandonedHelpers(pbJobs, mixedKey, runtimeId, 400);
      expect(reaped.attached).toBe(true);
      expect(reaped.ended.map((e) => e.pid)).toEqual([helperId.pid]);
      expect(reaped.ended[0]?.ended?.result).toBe('gone');
      expect(reaped.blockers.map((b) => b.pid).sort()).toEqual([notHelperId.pid, extraArgId.pid, mxcLiveId.pid].sort());
      expect(reaped.blockers.find((b) => b.pid === mxcLiveId.pid)?.reason).toBe('a Codex sandbox launcher is still running');
      expect(reaped.blockers.find((b) => b.pid === notHelperId.pid)?.reason).toBe('it is not a Codex file helper');
      expect(reaped.blockers.find((b) => b.pid === extraArgId.pid)?.reason).toBe('it is not a Codex file helper');

      expect(await waitUntilGone(helperId, 8_000)).toBe(true);
      for (const nonHelper of [notHelperId, extraArgId, mxcLiveId]) {
        expect((await inspectWindowsProcess(nonHelper.pid, nonHelper, false)).state).toBe('same');
        expect(await pbJobs.end(mixedKey, nonHelper, true)).toBe('not-helper');
        expect(await pbJobs.end(undefined, nonHelper, true)).toBe('not-helper');
        expect((await inspectWindowsProcess(nonHelper.pid, nonHelper, false)).state).toBe('same');
      }

      // Clean up all remaining processes in the job before teardown.
      await pbJobs.endJob(mixedKey, { adopt: true });
      await facade.closeSession(opened.sessionId).catch(() => undefined);
      await service.stop();
    }
  }, 90_000);

  // ---------------------------------------------------------------------------
  // Scenario 16 — Section 8 Items 5, 6, 7: v2 default ON, opt-outs, v1 stays OFF
  // ---------------------------------------------------------------------------
  it('Scenario 16 (Items 5–7 — v2 default ON, opt-outs, v1 unchanged): ordinary v2 start reports ready then live on first Codex/Gemini/Grok placement, opt-outs disable it, and v1 stays off', async () => {
    const savedChannel = process.env.LATTICE_INSTALL_CHANNEL;
    cleanups.push(() => {
      if (savedChannel === undefined) delete process.env.LATTICE_INSTALL_CHANNEL;
      else process.env.LATTICE_INSTALL_CHANNEL = savedChannel;
    });

    // Item 7: v1 stays off by default.
    const v1Flags = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v1' });
    expect(v1Flags.providerBroker).toBe(false);
    expect(readNativeHostFlags({}).providerBroker).toBe(false);

    // Item 5: Ordinary v2 start (no LATTICE_NATIVE_PROVIDER_BROKER env var) defaults providerBroker ON:
    // System says ready before placement, then live (live-in-v2 / win32-broker) after first Codex/Gemini/Grok placement.
    delete process.env[NATIVE_PROVIDER_BROKER_SWITCH];
    process.env.LATTICE_INSTALL_CHANNEL = 'v2';
    const v2Flags = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' });
    expect(v2Flags.providerBroker).toBe(true);
    // Ensure NO unapproved activation switch was flipped (runtimeHost defaults ON in v2 under Stage 1 C2; worktreePool and roomsCompare default ON in v2 under Stage 2 C2; worktreePoolUse is off since 2026-12-21; agentRegistryRead defaults ON in v2 under Stage 3A / Batch A).
    expect(v2Flags.agentRegistryRead).toBe(true);
    expect(v1Flags.agentRegistryRead).toBe(false);
    expect(v2Flags.roomsSqlite).toBe(false);
    expect(v2Flags.roomsCompare).toBe(true);
    expect(v2Flags.worktreePoolUse).toBe(false);
    expect(v2Flags.runtimeHost).toBe(true);
    // the Swarm engine is on by default in v2 (the owner, 2026-12-10); Voice-to-Swarm, its own switch, stays off
    expect(v2Flags.orchestrationV2).toBe(true);
    expect(v2Flags.voiceSwarm).toBe(false);
    expect(v2Flags.worktreePool).toBe(true);
    expect(v2Flags.headlessHost).toBe(false);
    expect(v2Flags.compute).toBe(false);

    {
      const root = mkTemp('act1-s16-v2-on-');
      const fx = writeFixtures(root);
      const { ctx, fetchStatus, service } = await bootAppService({
        root,
        fx,
        providerBroker: v2Flags.providerBroker,
        processHost: v2Flags.processHost,
      });

      const before = await fetchStatus();
      expect(before.channel).toBe('v2');
      expect(before.providerBroker.enabled).toBe(true);
      expect(before.providerBroker.active).toBe(false);
      expect(before.providerBroker.routing).toBe('ready');
      expect(before.tracks.find((t) => t.id === 'provider-broker')?.state).toBe('ready');

      const facade = ctx.nativeHosts!.providerV3!;
      const opened = await facade.openOrResume({
        sessionId: 's16-grok',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      const res = await facade.sendTurn({ operationId: 's16-op-1', orderingScope: 's16-grok', sessionId: opened.sessionId, text: 'hello-v2-default' });
      expect(res.result.state).toBe('finished');

      const after = await fetchStatus();
      expect(after.providerBroker.enabled).toBe(true);
      expect(after.providerBroker.active).toBe(true);
      expect(after.providerBroker.routing).toBe('win32-broker');
      const row = after.tracks.find((t) => t.id === 'provider-broker');
      expect(row?.state).toBe('live-in-v2');
      expect(row?.summary.toLowerCase()).toContain('live');

      await facade.closeSession(opened.sessionId);
      await service.stop();
    }

    // Item 6: LATTICE_NATIVE_PROVIDER_BROKER=off (and desktop --no-provider-broker / launch-v2.ps1 -ProviderBrokerOff)
    // disables providerBroker even when LATTICE_INSTALL_CHANNEL=v2, restoring the da877119 off path.
    {
      const v2OffFlags = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', [NATIVE_PROVIDER_BROKER_SWITCH]: 'off' });
      expect(v2OffFlags.providerBroker).toBe(false);
      expect(resolveProviderRuntimeJobs({ env: { LATTICE_INSTALL_CHANNEL: 'v2', [NATIVE_PROVIDER_BROKER_SWITCH]: 'off' } })).toBe(runtimeJobs);

      const root = mkTemp('act1-s16-v2-off-');
      const fx = writeFixtures(root);
      const { ctx, fetchStatus, service } = await bootAppService({
        root,
        fx,
        providerBroker: false,
        processHost: true,
      });

      const st = await fetchStatus();
      expect(st.providerBroker).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(st.tracks.find((t) => t.id === 'provider-broker')?.state).toBe('off');

      const broker = ctx.nativeHosts!.processHost as RustWin32BrokerClient;
      const brokerSpawnSpy = vi.spyOn(broker, 'startRuntimeStreamed');
      const psSpy = vi.spyOn(runtimeJobs, 'startRuntime');

      const facade = ctx.nativeHosts!.providerV3!;
      const opened = await facade.openOrResume({
        sessionId: 's16-grok-off',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      const res = await facade.sendTurn({ operationId: 's16-op-off', orderingScope: 's16-grok-off', sessionId: opened.sessionId, text: 'hello-v2-off' });
      expect(res.result.state).toBe('finished');
      expect(psSpy).toHaveBeenCalled();
      expect(brokerSpawnSpy).not.toHaveBeenCalled();

      await facade.closeSession(opened.sessionId);
      await service.stop();
    }
  }, 60_000);

  // ---------------------------------------------------------------------------
  // Scenario 16b — S9-3: explicit providerBroker opt-in when processHost is off
  // ---------------------------------------------------------------------------
  it('Scenario 16b (S9-3 — explicit provider opt-in when processHost is off): processHost/terminalHost stay off/fallback while explicit providerBroker=on places and cleans up via dedicatedProviderBroker', async () => {
    const trackedEnvKeys = [
      'LATTICE_INSTALL_CHANNEL',
      NATIVE_HOSTS_SWITCH,
      NATIVE_PROCESS_HOST_SWITCH,
      NATIVE_PROVIDER_BROKER_SWITCH,
      'AGENTIC_OS_CLAUDE_PROJECTS',
      'AGENTIC_OS_CODEX_SESSIONS',
      'AGENTIC_OS_CLAUDE_APP_SESSIONS',
      'AGENTIC_OS_CLAUDE_SESSIONS',
      'AGENTIC_OS_ANTIGRAVITY_DIRS',
      'AGENTIC_OS_GROK_SESSIONS',
    ] as const;
    const savedEnv = new Map<string, string | undefined>();
    for (const k of trackedEnvKeys) savedEnv.set(k, process.env[k]);
    cleanups.push(() => {
      for (const [k, v] of savedEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    const bootRealV2 = async (opts: {
      root: string;
      fx: ReturnType<typeof writeFixtures>;
      env?: Record<string, string | undefined>;
      nativeHostFlags?: Parameters<typeof startServer>[0]['nativeHostFlags'];
    }) => {
      delete process.env[NATIVE_HOSTS_SWITCH];
      delete process.env[NATIVE_PROCESS_HOST_SWITCH];
      delete process.env[NATIVE_PROVIDER_BROKER_SWITCH];
      process.env.LATTICE_INSTALL_CHANNEL = 'v2';
      const emptyAgentsRoot = path.join(opts.root, 'empty-agent-stores');
      fs.mkdirSync(emptyAgentsRoot, { recursive: true });
      process.env.AGENTIC_OS_CLAUDE_PROJECTS = path.join(emptyAgentsRoot, 'claude-projects');
      process.env.AGENTIC_OS_CODEX_SESSIONS = path.join(emptyAgentsRoot, 'codex-sessions');
      process.env.AGENTIC_OS_CLAUDE_APP_SESSIONS = path.join(emptyAgentsRoot, 'claude-app');
      process.env.AGENTIC_OS_CLAUDE_SESSIONS = path.join(emptyAgentsRoot, 'claude-sessions');
      process.env.AGENTIC_OS_ANTIGRAVITY_DIRS = path.join(emptyAgentsRoot, 'antigravity');
      process.env.AGENTIC_OS_GROK_SESSIONS = path.join(emptyAgentsRoot, 'grok-sessions');
      for (const [k, v] of Object.entries(opts.env ?? {})) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }

      const port = await allocateFreePort();
      const clientDevPort = await allocateFreePort();
      const cfg = loadConfig(
        {
          host: '127.0.0.1',
          port,
          clientDevPort,
          repoRoot: opts.fx.workDir,
          dataDir: opts.fx.dataDir,
          vaultPath: opts.fx.vaultDir,
          indexesDir: path.join(opts.root, 'indexes'),
          modules: {
            voice: false,
            'voice-talk': false,
            remote: false,
            graph: false,
            canvas: false,
            news: false,
            'local-models': false,
            'local-media': false,
            'mcp-gateway': false,
            previews: false,
            notifications: false,
            activity: false,
            issues: false,
            collaboration: false,
          },
          paths: {
            home: path.join(opts.root, 'fake-home'),
            localDir: path.join(opts.root, 'local'),
            worktrees: path.join(opts.root, 'worktrees'),
            attachments: path.join(opts.root, 'attachments'),
            backups: path.join(opts.root, 'backups'),
            gateway: path.join(opts.root, 'mcp'),
            updateMarker: path.join(opts.root, 'updating.json'),
            issuesInbox: path.join(opts.root, 'issues-inbox'),
          },
          providers: {
            claudeBinary: opts.fx.acpBin.path,
            grokBinary: opts.fx.acpBin.path,
            codexBinary: opts.fx.codexBin.path,
            antigravityBinary: opts.fx.agyBin.path,
          },
        },
        { ownerOnlyData: false },
      );

      let ctx!: AppContext;
      const service = await startServer({
        config: cfg,
        seedReal: true,
        discoverVault: false,
        ...(opts.nativeHostFlags ? { nativeHostFlags: opts.nativeHostFlags } : {}),
        nativeHostsOptions: {
          installChannel: 'v2',
          defaultV3DriversOptions: {
            grok: {
              bin: opts.fx.acpBin,
              grokHelpProbe: PASSING_GROK_HELP_PROBE,
            },
            antigravity: {
              bin: opts.fx.acpBin,
              agyAcpLiveVerified: true,
            },
            antigravityPerTurn: {
              bin: opts.fx.agyBin,
              paths: opts.fx.agyPaths,
              helpProbe: PASSING_AGY_HELP_PROBE,
              verifyRestrictedRules: () => ({ ok: true }),
            },
            codex: {
              confinedSetup: fixtureSetup, binary: opts.fx.codexBin,
              schemaValidator: async () => ({ version: '0.167.0', gaps: [] }),
            },
            localHermes: {
              bin: opts.fx.acpBin,
              env: { ...process.env, AOS_ACP_AGENT_NAME: 'hermes-agent' },
            },
          },
        },
        contextFactory: (c, o) => {
          ctx = createContext(c, { ...o, activityBackground: false });
          return ctx;
        },
      });
      cleanups.push(async () => { await service.stop().catch(() => undefined); });

      const key = readPageKey(opts.fx.dataDir);
      const headers = key ? { cookie: `${pageCookieName(port)}=${key}` } : {};
      const fetchStatus = async (): Promise<NativeHostsStatus> => {
        const res = await fetch(`http://127.0.0.1:${port}/api/native-hosts/status`, { headers });
        expect(res.status).toBe(200);
        return res.json() as Promise<NativeHostsStatus>;
      };

      return { service, ctx, fetchStatus };
    };

    // (a) v2 + LATTICE_NATIVE_PROCESS_HOST=off WITHOUT explicit provider opt-in:
    //     both via env AND via programmatic nativeHostFlags: { processHost: false } on a real v2 boot.
    for (const mode of ['env', 'programmatic'] as const) {
      const root = mkTemp(`act1-s16b-a-${mode}-`);
      const fx = writeFixtures(root);
      const ensureStartedSpy = vi.spyOn(RustWin32BrokerClient.prototype, 'ensureStarted');
      const { ctx, fetchStatus, service } = await bootRealV2({
        root,
        fx,
        ...(mode === 'env'
          ? { env: { [NATIVE_PROCESS_HOST_SWITCH]: 'off' } }
          : { nativeHostFlags: { processHost: false } }),
      });

      const st = await fetchStatus();
      expect(st.processHost, `mode=${mode}`).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(st.providerBroker, `mode=${mode}`).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(ctx.nativeHosts!.getProviderBrokerClient(), `mode=${mode}`).toBeUndefined();
      expect(ctx.nativeHosts!.processHost, `mode=${mode}`).toBeUndefined();
      expect(st.terminalHost.enabled, `mode=${mode}`).toBe(true);
      expect(st.terminalHost.active, `mode=${mode}`).toBe(false);
      expect(st.terminalHost.routing, `mode=${mode}`).toBe('fallback');
      expect(st.terminalHost.fallbackReason, `mode=${mode}`).toContain('--no-process-host');
      expect(ensureStartedSpy, `mode=${mode} must spawn zero Rust brokers`).not.toHaveBeenCalled();

      ensureStartedSpy.mockRestore();
      await service.stop();
    }

    // (b) v2 + LATTICE_NATIVE_PROCESS_HOST=off + explicit LATTICE_NATIVE_PROVIDER_BROKER=on (with terminalHost: true)
    {
      const root = mkTemp('act1-s16b-b-');
      const fx = writeFixtures(root);
      const spawnedInBroker: Array<{ key: string; pid: number; createdAtNs: string }> = [];
      const origProtoSpawn = RustWin32BrokerClient.prototype.startRuntimeStreamed;
      const protoSpawnSpy = vi.spyOn(RustWin32BrokerClient.prototype, 'startRuntimeStreamed').mockImplementation(
        async function (this: RustWin32BrokerClient, key, req, onExit, watch, timeoutMs) {
          const reply = await origProtoSpawn.call(this, key, req, onExit, watch, timeoutMs);
          if (reply.result === 'started') {
            const snap = await this.members(key);
            const found = snap.members.find(
              (m) => m.pid === reply.identity.pid && m.createdAtNs === reply.identity.createdAtNs,
            );
            expect(snap.attached).toBe(true);
            expect(found).toBeDefined();
            spawnedInBroker.push({ key, pid: reply.identity.pid, createdAtNs: reply.identity.createdAtNs });
          }
          return reply;
        },
      );

      const { ctx, fetchStatus, service } = await bootRealV2({
        root,
        fx,
        env: {
          [NATIVE_PROCESS_HOST_SWITCH]: 'off',
          [NATIVE_PROVIDER_BROKER_SWITCH]: 'on',
        },
      });

      const before = await fetchStatus();
      expect(before.processHost).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(ctx.nativeHosts!.processHost).toBeUndefined();
      expect(before.terminalHost.enabled).toBe(true);
      expect(before.terminalHost.active).toBe(false);
      expect(before.terminalHost.routing).toBe('fallback');
      expect(before.terminalHost.fallbackReason).toContain('--no-process-host');
      // Before any turn (and BEFORE calling getProviderBrokerClient()), providerBroker MUST report 'ready' (NOT 'fallback').
      expect(before.providerBroker).toEqual({
        enabled: true,
        active: false,
        routing: 'ready',
        placedCount: 0,
        fallbackCount: 0,
        activeJobCount: 0,
      });

      // Run a real stand-in Grok ACP provider turn through ctx.nativeHosts.providerV3.
      const facade = ctx.nativeHosts!.providerV3!;
      const opened = await facade.openOrResume({
        sessionId: 's16b-b-grok',
        provider: 'grok',
        visibility: 'durable',
        confinement: 'standard-local',
        cwd: fx.workDir,
        config: { model: 'grok-standin', policy: 'review', trustRuntime: false },
      });
      const res = await facade.sendTurn({
        operationId: 's16b-b-op-1',
        orderingScope: 's16b-b-grok',
        sessionId: opened.sessionId,
        text: 'hello-s9-3-dedicated-broker',
      });
      expect(res.result.state).toBe('finished');

      const client = ctx.nativeHosts!.getProviderBrokerClient() as RustWin32BrokerClient | undefined;
      expect(client).toBeDefined();
      expect(client).toBeInstanceOf(RustWin32BrokerClient);
      expect(client!.health().ready).toBe(true);
      expect(ctx.nativeHosts!.processHost).toBeUndefined();

      const after = await fetchStatus();
      expect(after.processHost).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(after.terminalHost.active).toBe(false);
      expect(after.terminalHost.routing).toBe('fallback');
      expect(after.terminalHost.fallbackReason).toContain('--no-process-host');
      expect(after.providerBroker.enabled).toBe(true);
      expect(after.providerBroker.active).toBe(true);
      expect(after.providerBroker.routing).toBe('win32-broker');
      expect(after.providerBroker.placedCount).toBeGreaterThanOrEqual(1);
      expect(after.providerBroker.fallbackCount).toBe(0);

      // Verify stand-in provider process was placed in a Win32 broker job by PID + creation time.
      expect(spawnedInBroker.length).toBeGreaterThanOrEqual(1);
      const placed = spawnedInBroker.at(-1)!;
      const owned = facade.getOwnedProcesses(opened.sessionId);
      expect(owned.length).toBe(1);
      expect(owned[0]!.pid).toBe(placed.pid);
      expect(owned[0]!.createdAt).toBe(unixNsToFiletimeTicks(placed.createdAtNs));
      expect(ctx.nativeHosts!.isProviderBrokerPid(owned[0]!)).toBe(true);
      const brokerInspect = await client!.inspectPid(owned[0]!.pid);
      expect(brokerInspect.state).toBe('same');
      expect(brokerInspect.identity?.pid).toBe(owned[0]!.pid);
      expect(unixNsToFiletimeTicks(brokerInspect.identity?.createdAtNs ?? '')).toBe(owned[0]!.createdAt);
      const liveMembers = await client!.members(placed.key);
      expect(liveMembers.attached).toBe(true);
      expect(liveMembers.members.some((m) => m.pid === placed.pid && m.createdAtNs === placed.createdAtNs)).toBe(true);

      // Capture verified PID + creation time of both dedicated broker and stand-in provider before service.stop().
      const brokerPid = client!.brokerPid;
      expect(brokerPid).toBeGreaterThan(0);
      const brokerObs = await inspectWindowsProcess(brokerPid!, undefined, false);
      expect(brokerObs.state).toBe('same');
      const brokerId = brokerObs.identity!;
      const providerId = owned[0]!;
      verifiedPidsToClean.push(brokerId, providerId);

      protoSpawnSpy.mockRestore();
      await service.stop();

      expect(await waitUntilGone(brokerId, 10_000), 'dedicatedProviderBroker must exit cleanly on service.stop()').toBe(true);
      expect(await waitUntilGone(providerId, 10_000), 'stand-in provider must exit cleanly on service.stop()').toBe(true);
    }

    // (c) v2 + LATTICE_NATIVE_PROCESS_HOST=off + explicit LATTICE_NATIVE_PROVIDER_BROKER=off
    {
      const root = mkTemp('act1-s16b-c-');
      const fx = writeFixtures(root);
      const { ctx, fetchStatus, service } = await bootRealV2({
        root,
        fx,
        env: {
          [NATIVE_PROCESS_HOST_SWITCH]: 'off',
          [NATIVE_PROVIDER_BROKER_SWITCH]: 'off',
        },
      });

      const st = await fetchStatus();
      expect(st.processHost).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(st.providerBroker).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(ctx.nativeHosts!.getProviderBrokerClient()).toBeUndefined();
      await service.stop();
    }

    // (d) v2 + LATTICE_NATIVE_HOSTS=off + explicit LATTICE_NATIVE_PROVIDER_BROKER=on
    {
      const root = mkTemp('act1-s16b-d-');
      const fx = writeFixtures(root);
      const spawnedInBroker: Array<{ key: string; pid: number; createdAtNs: string }> = [];
      const origProtoSpawn = RustWin32BrokerClient.prototype.startRuntimeStreamed;
      const protoSpawnSpy = vi.spyOn(RustWin32BrokerClient.prototype, 'startRuntimeStreamed').mockImplementation(
        async function (this: RustWin32BrokerClient, key, req, onExit, watch, timeoutMs) {
          const reply = await origProtoSpawn.call(this, key, req, onExit, watch, timeoutMs);
          if (reply.result === 'started') {
            const snap = await this.members(key);
            expect(snap.attached).toBe(true);
            expect(snap.members.some((m) => m.pid === reply.identity.pid && m.createdAtNs === reply.identity.createdAtNs)).toBe(true);
            spawnedInBroker.push({ key, pid: reply.identity.pid, createdAtNs: reply.identity.createdAtNs });
          }
          return reply;
        },
      );

      const { ctx, fetchStatus, service } = await bootRealV2({
        root,
        fx,
        env: {
          [NATIVE_HOSTS_SWITCH]: 'off',
          [NATIVE_PROVIDER_BROKER_SWITCH]: 'on',
        },
      });

      const before = await fetchStatus();
      expect(before.processHost).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(ctx.nativeHosts!.processHost).toBeUndefined();
      expect(before.providerBroker).toEqual({
        enabled: true,
        active: false,
        routing: 'ready',
        placedCount: 0,
        fallbackCount: 0,
        activeJobCount: 0,
      });

      const facade = ctx.nativeHosts!.providerV3!;
      const opened = await facade.openOrResume({
        sessionId: 's16b-d-agy-pt',
        provider: 'antigravity',
        visibility: 'durable',
        confinement: 'project-restricted',
        cwd: fx.workDir,
        config: { model: 'default', policy: 'review', trustRuntime: false },
      });
      const res = await facade.sendTurn({
        operationId: 's16b-d-op-1',
        orderingScope: 's16b-d-agy-pt',
        sessionId: opened.sessionId,
        text: 'hello-s9-3-hosts-off',
      });
      expect(res.result.state).toBe('finished');

      const client = ctx.nativeHosts!.getProviderBrokerClient() as RustWin32BrokerClient | undefined;
      expect(client).toBeDefined();
      expect(client).toBeInstanceOf(RustWin32BrokerClient);
      expect(client!.health().ready).toBe(true);
      expect(ctx.nativeHosts!.processHost).toBeUndefined();

      const after = await fetchStatus();
      expect(after.processHost).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(after.providerBroker.enabled).toBe(true);
      expect(after.providerBroker.active).toBe(true);
      expect(after.providerBroker.routing).toBe('win32-broker');
      expect(after.providerBroker.placedCount).toBeGreaterThanOrEqual(1);
      expect(after.providerBroker.fallbackCount).toBe(0);
      expect(spawnedInBroker.length).toBeGreaterThanOrEqual(1);

      const brokerPid = client!.brokerPid;
      expect(brokerPid).toBeGreaterThan(0);
      const brokerObs = await inspectWindowsProcess(brokerPid!, undefined, false);
      expect(brokerObs.state).toBe('same');
      const brokerId = brokerObs.identity!;
      const providerId: OwnedProcessIdentity = {
        pid: spawnedInBroker.at(-1)!.pid,
        createdAt: unixNsToFiletimeTicks(spawnedInBroker.at(-1)!.createdAtNs),
        executable: fx.agyBin.path,
      };
      verifiedPidsToClean.push(brokerId, providerId);

      protoSpawnSpy.mockRestore();
      await service.stop();

      expect(await waitUntilGone(brokerId, 10_000), 'dedicatedProviderBroker must exit cleanly on service.stop()').toBe(true);
      expect(await waitUntilGone(providerId, 10_000), 'stand-in per-turn provider must be gone on service.stop()').toBe(true);
    }
  }, 90_000);
});
