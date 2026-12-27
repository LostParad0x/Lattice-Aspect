import { fixtureInventory, fixtureSetup } from './codex-inventory.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createContext } from '../../../app.js';
import { loadConfig } from '../../../config.js';
import {
  bundledClaudeBinary,
  selectClaudeBinary,
  type ClaudeAuthRoute,
} from '../../../agents/managed/claude-preflight.js';
import type { ManagedAgentRegistryHook } from '../../../agents/managed/service.js';
import { clearResolvedBinaryCache } from '../../common.js';
import { RuntimeHostServer, resolveHostProviderDriverOptions } from '../../../runtime-host/host-process.js';
import { createLocalIpcEndpoint } from '../../../runtime-host/transport.js';
import type { CodexRpcConnection, CodexTransportSpec } from '../drivers/codex-pool.js';
import {
  ClaudeV3Driver,
  CLAUDE_ROUTE_REQUIRED_ERROR,
  CodexV3Driver,
  type ClaudeQueryFactory,
  type ClaudeQueryLaunchOptions,
  type ProviderCapabilities,
  type ProviderDriver,
  type ProviderSession,
  type ProviderTurnInput,
  type ProviderTurnSink,
} from '../index.js';

const STANDIN_CAPS: ProviderCapabilities = {
  streaming: true,
  cooperativeStop: true,
  interactiveApprovals: true,
  interactiveQuestions: true,
  hostTools: true,
  mcpGating: true,
  mcpReadOnly: true,
  attachments: true,
  directImages: true,
  toolPictures: false,
  nativeTitleSync: true,
  ephemeralHelperMode: true,
  backgroundTasks: false,
  subagents: false,
  fork: false,
  rewind: false,
  compact: false,
  confinementModes: ['read-only', 'project-restricted', 'standard-local', 'trusted'],
};

function createFakeCodexRpc(poolKey: string, accountType: 'chatgpt' | 'apiKey'): CodexRpcConnection {
  const notifHandlers = new Set<(method: string, params: any) => void>();
  const exitHandlers = new Set<(info: { readonly code: number | null; readonly signal: string | null }) => void>();
  let closed = false;
  let threadCounter = 0;
  let turnCounter = 0;

  const buildThreadPolicy = (params: any) => {
    const isWrite = params?.sandbox === 'workspace-write';
    return {
      sandbox: { type: isWrite ? 'workspaceWrite' : 'readOnly', networkAccess: params?.config?.sandbox_workspace_write?.network_access ?? false },
      approvalPolicy: params?.approvalPolicy ?? 'on-request',
      approvalsReviewer: 'user',
      ...(params?.permissions ? { activePermissionProfile: { id: params.permissions } } : {}),
      model: params?.model,
      modelProvider: params?.modelProvider,
    };
  };

  return {
    pid: 4242,
    poolKey,
    async request(method: string, params?: any) {
      if (method === 'initialize') {
        return { userAgent: 'codex-app-server/0.167.0 (Windows)' };
      }
      if (method === 'config/read') {
        return { config: { mcp_servers: {} } };
      }
      if (method === 'account/read') {
        return {
          account: accountType === 'chatgpt'
            ? { type: 'chatgpt', email: 'standin@example.test', planType: 'pro' }
            : { type: 'apiKey' },
          requiresOpenaiAuth: true,
        };
      }
      const inventory = fixtureInventory(method, params);
      if (inventory) return inventory;
      if (method === 'mcpServerStatus/list') {
        return { data: [], nextCursor: null };
      }
      if (method === 'skills/list' || method === 'plugin/list') {
        return { data: [] };
      }
      if (method === 'thread/start' && params?.historyMode) return { thread: { id: 'source-' + threadCounter, historyMode: 'paginated', ephemeral: false } };
      if (method === 'thread/unsubscribe' || method === 'thread/name/set') return {};
      if (method === 'thread/fork' || method === 'thread/start') {
        threadCounter += 1;
        return {
          thread: { id: `codex-thread-${accountType}-${threadCounter}`, historyMode: 'paginated', ephemeral: false, attachedToThreadId: params.threadId, forkedFromId: params.threadId },
          ...buildThreadPolicy(params),
        };
      }
      if (method === 'thread/resume') {
        return {
          thread: { id: params?.threadId ?? `codex-thread-${accountType}-resumed` },
          ...buildThreadPolicy(params),
        };
      }
      if (method === 'turn/start') {
        turnCounter += 1;
        const turnId = `codex-turn-${accountType}-${turnCounter}`;
        const threadId = String(params?.threadId ?? `codex-thread-${accountType}-${threadCounter}`);
        setTimeout(() => {
          for (const h of notifHandlers) {
            h('item/agentMessage/delta', { threadId, turnId, itemId: `item-${turnId}`, delta: `CODEX_OK:${accountType}` });
            h('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
          }
        }, 5);
        return { turn: { id: turnId } };
      }
      return {};
    },
    async notify() {
      return undefined;
    },
    async respond() {
      return undefined;
    },
    async respondError() {
      return undefined;
    },
    onNotification(handler) {
      notifHandlers.add(handler);
      return () => notifHandlers.delete(handler);
    },
    onServerRequest() {
      return () => undefined;
    },
    onExit(handler) {
      exitHandlers.add(handler);
      return () => exitHandlers.delete(handler);
    },
    isClosed() {
      return closed;
    },
    hasConfirmedExit() {
      return closed;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const h of exitHandlers) h({ code: 0, signal: null });
    },
  };
}

describe('Track 1 — C1 carried items (binary parity, live route reload, finish-during-detach, registry hook)', () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => undefined);
    }
    while (dirs.length) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Item 1: host and service share selectClaudeBinary so explicit valid, missing fail-closed, default, and profile cases cannot drift', async () => {
    const root = mkTemp('lattice-t1-claude-bin-');
    const dataDirValid = path.join(root, 'data-valid');
    const dataDirMissing = path.join(root, 'data-missing');
    const dataDirDefault = path.join(root, 'data-default');
    const dataDirProfile = path.join(root, 'data-profile');
    for (const d of [dataDirValid, dataDirMissing, dataDirDefault, dataDirProfile]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const customClaude = path.join(root, 'standin-claude.cjs');
    fs.writeFileSync(customClaude, 'process.exit(0);\n', 'utf8');
    const missingClaude = path.join(root, 'definitely-missing-claude.exe');
    const profileDir = path.join(root, 'claude-profile');
    fs.mkdirSync(profileDir, { recursive: true });

    // (a) Explicit valid binary: host and service choose the exact same binary and suppress bundled fallback.
    fs.writeFileSync(
      path.join(dataDirValid, 'config.json'),
      JSON.stringify({ providers: { claudeBinary: customClaude } }),
      'utf8',
    );
    const hostValid = await resolveHostProviderDriverOptions(dataDirValid);
    const ctxValid = createContext(
      loadConfig({ dataDir: dataDirValid, vaultPath: path.join(root, 'missing-vault'), providers: { claudeBinary: customClaude } }),
      { seedReal: false, discoverVault: false, nativeHostFlags: { providerV3: true } },
    );
    void ctxValid.rooms.stop();
    cleanups.push(() => ctxValid.agents.managed?.shutdown());
    const svcValidDriver = ctxValid.nativeHosts!.providerV3!.core.registry.get('claude') as unknown as {
      options: { installedBinary?: { path: string; prefixArgs?: readonly string[] }; bundledBinary?: { path: string } };
    };
    expect(hostValid.claude?.installedBinary?.path).toBeTruthy();
    expect(svcValidDriver.options.installedBinary?.path).toBe(hostValid.claude?.installedBinary?.path);
    expect(svcValidDriver.options.installedBinary?.prefixArgs).toEqual(hostValid.claude?.installedBinary?.prefixArgs);
    expect(hostValid.claude?.bundledBinary).toBeUndefined();
    expect(svcValidDriver.options.bundledBinary).toBeUndefined();

    // (b) Explicit missing binary: BOTH host and service fail closed with the same sentinel path and NO bundled fallback.
    fs.writeFileSync(
      path.join(dataDirMissing, 'config.json'),
      JSON.stringify({ providers: { claudeBinary: missingClaude } }),
      'utf8',
    );
    const hostMissing = await resolveHostProviderDriverOptions(dataDirMissing);
    const ctxMissing = createContext(
      loadConfig({ dataDir: dataDirMissing, vaultPath: path.join(root, 'missing-vault'), providers: { claudeBinary: missingClaude } }),
      { seedReal: false, discoverVault: false, nativeHostFlags: { providerV3: true } },
    );
    void ctxMissing.rooms.stop();
    cleanups.push(() => ctxMissing.agents.managed?.shutdown());
    const svcMissingDriver = ctxMissing.nativeHosts!.providerV3!.core.registry.get('claude') as unknown as {
      options: { installedBinary?: { path: string }; bundledBinary?: { path: string } };
    };
    expect(hostMissing.claude?.installedBinary?.path).toBe(path.resolve(missingClaude));
    expect(svcMissingDriver.options.installedBinary?.path).toBe(path.resolve(missingClaude));
    expect(hostMissing.claude?.bundledBinary).toBeUndefined();
    expect(svcMissingDriver.options.bundledBinary).toBeUndefined();

    // (c) Explicit bare default 'claude': matches omitted config and allows bundled fallback when installed is skipped/absent.
    const skippedCmd = { path: 'C:\\fake\\claude.cmd', needsShell: true };
    const bundledFake = { path: 'C:\\sdk\\claude.exe', needsShell: false };
    const bareDefault = selectClaudeBinary({
      configuredBinary: 'claude',
      dataDir: dataDirDefault,
      resolveInstalled: () => skippedCmd,
      resolveBundled: () => bundledFake,
    });
    const omittedDefault = selectClaudeBinary({
      configuredBinary: undefined,
      dataDir: dataDirDefault,
      resolveInstalled: () => skippedCmd,
      resolveBundled: () => bundledFake,
    });
    expect(bareDefault).toEqual(omittedDefault);
    expect(bareDefault.chosen).toEqual(bundledFake);
    expect(bareDefault.bundled).toEqual(bundledFake);

    // (d) Explicit claudeProfile: suppresses bundled fallback in both host and service.
    const profileObj = { home: profileDir, userHome: profileDir, tempDir: profileDir };
    fs.writeFileSync(
      path.join(dataDirProfile, 'config.json'),
      JSON.stringify({ providers: { claudeProfile: profileObj } }),
      'utf8',
    );
    const hostProfile = await resolveHostProviderDriverOptions(dataDirProfile);
    const ctxProfile = createContext(
      loadConfig({ dataDir: dataDirProfile, vaultPath: path.join(root, 'missing-vault'), providers: { claudeProfile: profileObj } }),
      { seedReal: false, discoverVault: false, nativeHostFlags: { providerV3: true } },
    );
    void ctxProfile.rooms.stop();
    cleanups.push(() => ctxProfile.agents.managed?.shutdown());
    const svcProfileDriver = ctxProfile.nativeHosts!.providerV3!.core.registry.get('claude') as unknown as {
      options: { bundledBinary?: { path: string } };
    };
    expect(hostProfile.claude?.bundledBinary).toBeUndefined();
    expect(svcProfileDriver.options.bundledBinary).toBeUndefined();
    // Sanity check: bundledClaudeBinary is still exported and callable.
    expect(typeof bundledClaudeBinary).toBe('function');
  });

  it('Item 2: Claude and Codex routes are re-read from config.json on subsequent sessions/turns without restarting the host', async () => {
    const root = mkTemp('lattice-t1-live-routes-');
    const dataDir = path.join(root, 'data');
    const cwd = path.join(root, 'work');
    const claudeHome = path.join(root, 'claude-home');
    const binDir = path.join(root, 'fixtures-bin');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(claudeHome, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const cfgPath = path.join(dataDir, 'config.json');

    const createInertFixtureCmd = (name: 'claude' | 'codex') => {
      const entryName = `${name}-inert-fixture.cjs`;
      fs.writeFileSync(path.join(binDir, entryName), "throw new Error('Inert test fixture must not execute');\n", 'utf8');
      const cmdPath = path.join(binDir, `${name}.cmd`);
      fs.writeFileSync(cmdPath, `@echo off\r\n"%_prog%" "%dp0%\\${entryName}" %*\r\n`, 'utf8');
      return cmdPath;
    };
    const prevClaudeBin = process.env.AGENTIC_OS_CLAUDE_BIN;
    const prevCodexBin = process.env.AGENTIC_OS_CODEX_BIN;
    process.env.AGENTIC_OS_CLAUDE_BIN = createInertFixtureCmd('claude');
    process.env.AGENTIC_OS_CODEX_BIN = createInertFixtureCmd('codex');

    try {
      // Start with NO Claude route and Codex chatgpt route.
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          providers: {
            codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' },
          },
        }),
        'utf8',
      );

      const hostOpts = await resolveHostProviderDriverOptions(dataDir);

    // --- Claude dynamic config.json reload ---
    const claudeLaunches: ClaudeQueryLaunchOptions[] = [];
    let claudeTurnIdx = 0;
    const fakeClaudeFactory: ClaudeQueryFactory = (input, launchOptions) => {
      claudeLaunches.push(launchOptions);
      const isSub = !launchOptions.env.ANTHROPIC_API_KEY;
      const iter = input[Symbol.asyncIterator]();
      let closed = false;
      let wakeClose: (() => void) | undefined;
      const closeSignal = new Promise<{ done: true; value: undefined }>((r) => {
        wakeClose = () => r({ done: true, value: undefined });
      });
      return {
        binary: launchOptions.binary,
        generation: launchOptions.generation,
        async accountInfo() {
          return isSub
            ? { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'none' }
            : { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' };
        },
        async interrupt() { return undefined; },
        async close() {
          closed = true;
          wakeClose?.();
        },
        async *[Symbol.asyncIterator]() {
          while (!closed) {
            const next = await Promise.race([iter.next(), closeSignal]);
            if (closed || next.done) break;
            claudeTurnIdx += 1;
            const sessionId = launchOptions.resume ?? `claude-live-sess-${claudeTurnIdx}`;
            yield {
              type: 'system',
              subtype: 'init',
              session_id: sessionId,
              permissionMode: 'default',
              apiKeySource: isSub ? 'none' : 'ANTHROPIC_API_KEY',
              tools: [...launchOptions.tools],
              skills: [],
              plugins: [],
              mcp_servers: [],
            };
            yield {
              type: 'assistant',
              message: { content: [{ type: 'text', text: isSub ? 'CLAUDE_SUB_OK' : 'CLAUDE_APIKEY_OK' }] },
            };
            yield {
              type: 'result',
              subtype: 'success',
              terminal_reason: 'completed',
              user_message_uuid: next.value.uuid,
              session_id: sessionId,
              is_error: false,
            };
          }
        },
      };
    };

    const claudeDriver = new ClaudeV3Driver({
      ...hostOpts.claude,
      env: { PATH: process.env.PATH ?? '', ANTHROPIC_API_KEY: 'sk-ant-test-standin-value' },
      queryFactory: fakeClaudeFactory,
      binaryVerifier: async () => ({ version: '2.1.285' }),
      subscriptionSignInVerifier: async () => undefined,
      cliChecker: async () => ({ turnCheck: { ok: true }, version: '2.1.285' }),
    });
    cleanups.push(() => claudeDriver.dispose());

    // 1. Before config.json has a Claude route, opening a session fails closed.
    await expect(
      claudeDriver.openSession({
        sessionId: 'claude-s1',
        provider: 'claude',
        cwd,
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toThrow(CLAUDE_ROUTE_REQUIRED_ERROR);

    // 2. Write api-key-approved into config.json WITHOUT recreating driver/host.
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        providers: {
          claudeManagedAuth: 'api-key-approved',
          codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' },
        },
      }),
      'utf8',
    );
    const claudeSess = await claudeDriver.openSession({
      sessionId: 'claude-s1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    const r1 = await claudeSess.dispatchTurn(
      { operationId: 'cl-op-1', text: 'turn 1' },
      { emit: () => undefined, onControlRequest: () => undefined },
    );
    expect(r1.state).toBe('finished');
    expect(r1.text).toContain('CLAUDE_APIKEY_OK');
    expect(claudeLaunches).toHaveLength(1);
    expect(claudeLaunches[0]!.env.ANTHROPIC_API_KEY).toBe('sk-ant-test-standin-value');

    // 3. Switch config.json to subscription-oauth WITHOUT restarting host or reopening session.
    const subRoute: ClaudeAuthRoute = {
      apiProvider: 'firstParty',
      credential: 'subscription-oauth',
      selection: 'claude.ai',
    };
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        providers: {
          claudeManagedAuth: 'provider-approved',
          claudeManagedRoute: subRoute,
          claudeManagedRouteChoice: { choice: 'subscription', route: subRoute },
          claudeProfile: { home: claudeHome, userHome: claudeHome, tempDir: claudeHome },
          codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' },
        },
      }),
      'utf8',
    );
    const r2 = await claudeSess.dispatchTurn(
      { operationId: 'cl-op-2', text: 'turn 2' },
      { emit: () => undefined, onControlRequest: () => undefined },
    );
    expect(r2.state).toBe('finished');
    expect(r2.text).toContain('CLAUDE_SUB_OK');
    expect(claudeLaunches).toHaveLength(2);
    expect(claudeLaunches[1]!.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(claudeLaunches[1]!.env.CLAUDE_CONFIG_DIR).toBe(claudeHome);

    // --- Codex dynamic config.json reload ---
    const codexSpawns: CodexTransportSpec[] = [];
    const codexDriver = new CodexV3Driver({
      ...hostOpts.codex,
      env: { PATH: process.env.PATH ?? '', OPENAI_API_KEY: 'sk-openai-standin-value' },
      schemaValidator: async () => ({ version: '0.99.0', gaps: [] }),
      restrictedProbeRunner: async () => ({ ok: true, at: new Date().toISOString(), detail: 'ok', checks: [] }),
      confinedSetup: fixtureSetup,
      transportFactory: async (spec) => {
        codexSpawns.push(spec);
        return createFakeCodexRpc(spec.poolKey, spec.route?.account === 'apiKey' ? 'apiKey' : 'chatgpt');
      },
    });
    cleanups.push(() => codexDriver.dispose());

    // Turn 1 uses initial chatgpt route from config.json.
    const codexSess = await codexDriver.openSession({
      sessionId: 'codex-s1',
      provider: 'codex',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
    });
    const cx1 = await codexSess.dispatchTurn(
      { operationId: 'cx-op-1', text: 'codex turn 1' },
      { emit: () => undefined, onControlRequest: () => undefined },
    );
    expect(cx1.state).toBe('finished');
    expect(cx1.text).toContain('CODEX_OK:chatgpt');
    expect(codexSpawns).toHaveLength(1);
    expect(codexSpawns[0]!.route).toEqual({ account: 'chatgpt', modelProvider: 'openai' });

    // Mutate config.json to apiKey route WITHOUT restarting host or driver.
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        providers: {
          codexManagedRoute: { account: 'apiKey', modelProvider: 'openai' },
        },
      }),
      'utf8',
    );
    const cx2 = await codexSess.dispatchTurn(
      { operationId: 'cx-op-2', text: 'codex turn 2' },
      { emit: () => undefined, onControlRequest: () => undefined },
    );
    expect(cx2.state).toBe('finished');
    expect(cx2.text).toContain('CODEX_OK:apiKey');
    expect(codexSpawns).toHaveLength(2);
      expect(codexSpawns[1]!.route).toEqual({ account: 'apiKey', modelProvider: 'openai' });
      expect(codexSpawns[1]!.poolKey).not.toBe(codexSpawns[0]!.poolKey);
    } finally {
      if (prevClaudeBin === undefined) delete process.env.AGENTIC_OS_CLAUDE_BIN;
      else process.env.AGENTIC_OS_CLAUDE_BIN = prevClaudeBin;
      if (prevCodexBin === undefined) delete process.env.AGENTIC_OS_CODEX_BIN;
      else process.env.AGENTIC_OS_CODEX_BIN = prevCodexBin;
    }
  });

  it('Item 2b: production Claude dispatch fails closed when AGENTIC_OS_CLAUDE_BIN is unset and PATH has no Claude binary', async () => {
    const root = mkTemp('lattice-t1-missing-bin-');
    const dataDir = path.join(root, 'data');
    const cwd = path.join(root, 'work');
    const cleanHome = path.join(root, 'clean-home');
    const unrelatedBin = path.join(root, 'unrelated-bin');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(cleanHome, { recursive: true });
    fs.mkdirSync(unrelatedBin, { recursive: true });
    fs.writeFileSync(path.join(unrelatedBin, 'unrelated-tool.cmd'), '@echo off\r\nexit /b 0\r\n', 'utf8');

    const prevEnv = {
      AGENTIC_OS_CLAUDE_BIN: process.env.AGENTIC_OS_CLAUDE_BIN,
      PATH: process.env.PATH,
      USERPROFILE: process.env.USERPROFILE,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
    };
    delete process.env.AGENTIC_OS_CLAUDE_BIN;
    process.env.PATH = process.platform === 'win32'
      ? `${unrelatedBin};C:\\Windows\\System32;C:\\Windows`
      : `${unrelatedBin}:/usr/bin:/bin`;
    process.env.USERPROFILE = cleanHome;
    process.env.LOCALAPPDATA = cleanHome;
    clearResolvedBinaryCache('claude');

    try {
      fs.writeFileSync(
        path.join(dataDir, 'config.json'),
        JSON.stringify({
          providers: {
            claudeManagedAuth: 'api-key-approved',
          },
        }),
        'utf8',
      );
      const hostOpts = await resolveHostProviderDriverOptions(dataDir);
      const launches: ClaudeQueryLaunchOptions[] = [];
      const claudeDriver = new ClaudeV3Driver({
        ...hostOpts.claude,
        env: { PATH: process.env.PATH ?? '', ANTHROPIC_API_KEY: 'sk-ant-test-standin-value' },
        queryFactory: (_input, launchOptions) => {
          launches.push(launchOptions);
          throw new Error('queryFactory must not run when binary is missing');
        },
        binaryVerifier: async () => ({ version: '2.1.285' }),
        subscriptionSignInVerifier: async () => undefined,
        cliChecker: async () => ({ turnCheck: { ok: true }, version: '2.1.285' }),
      });
      cleanups.push(() => claudeDriver.dispose());

      const sess = await claudeDriver.openSession({
        sessionId: 'claude-missing-s1',
        provider: 'claude',
        cwd,
        visibility: 'durable',
        confinement: 'project-restricted',
      });
      const res = await sess.dispatchTurn(
        { operationId: 'cl-missing-op-1', text: 'must fail closed' },
        { emit: () => undefined, onControlRequest: () => undefined },
      );
      expect(res.state).toBe('failed');
      expect(res.error ?? '').toMatch(/Claude Code is not installed|was not found|cannot run managed turns/i);
      expect(launches).toHaveLength(0);
    } finally {
      if (prevEnv.AGENTIC_OS_CLAUDE_BIN === undefined) delete process.env.AGENTIC_OS_CLAUDE_BIN;
      else process.env.AGENTIC_OS_CLAUDE_BIN = prevEnv.AGENTIC_OS_CLAUDE_BIN;
      process.env.PATH = prevEnv.PATH;
      process.env.USERPROFILE = prevEnv.USERPROFILE;
      process.env.LOCALAPPDATA = prevEnv.LOCALAPPDATA;
      clearResolvedBinaryCache('claude');
    }
  });

  it('Item 4: zero duplicate text when a hosted turn finishes during detach (both with zero pre-detach text and with partial pre-detach text)', async () => {
    const root = mkTemp('lattice-t1-detach-dedupe-');
    const dataDir = path.join(root, 'data');
    const projectDir = path.join(root, 'project');
    const journalDir = path.join(dataDir, 'native-hosts', 'runtime-journal');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(journalDir, { recursive: true });

    const endpoint = createLocalIpcEndpoint('lattice-t1-detach-dedupe');
    const authToken = 'c'.repeat(64);

    // Controllable stand-in driver running inside a real RuntimeHostServer.
    const turnGates = new Map<string, {
      release: () => void;
      started: Promise<void>;
      markStarted: () => void;
      finished: Promise<void>;
      markFinished: () => void;
      gate: Promise<void>;
    }>();
    const makeGate = (tag: string) => {
      let release!: () => void;
      let markStarted!: () => void;
      let markFinished!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const started = new Promise<void>((r) => { markStarted = r; });
      const finished = new Promise<void>((r) => { markFinished = r; });
      const entry = { release, started, markStarted, finished, markFinished, gate };
      turnGates.set(tag, entry);
      return entry;
    };

    const hostServer = new RuntimeHostServer({
      journalDir,
      endpoint,
      authToken,
      defaultDriversFailClosed: false,
    });

    const hostDriver: ProviderDriver = {
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: STANDIN_CAPS,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          lifecycle: 'persistent',
          visibility: spec.visibility,
          capabilities: STANDIN_CAPS,
          async dispatchTurn(input: ProviderTurnInput, sink: ProviderTurnSink) {
            const isPartial = input.text.includes('CASE_PARTIAL');
            const tag = isPartial ? 'partial' : 'nopre';
            const gateEntry = turnGates.get(tag);
            sink.emit({ kind: 'identified', nativeId: `native-${tag}` });
            sink.emit({ kind: 'acknowledged', nativeTurnId: `nt-${input.operationId}` });
            if (isPartial) {
              sink.emit({ kind: 'text', text: 'BEFORE_DETACH_PART ' });
            }
            gateEntry?.markStarted();
            if (gateEntry) await gateEntry.gate;
            const tail = isPartial ? 'DURING_DETACH_PART' : 'DETACH_FINISH_NO_PRE_TEXT';
            sink.emit({ kind: 'text', text: tail });
            gateEntry?.markFinished();
            return {
              operationId: input.operationId,
              state: 'finished',
              nativeTurnId: `nt-${input.operationId}`,
              text: isPartial ? 'BEFORE_DETACH_PART DURING_DETACH_PART' : 'DETACH_FINISH_NO_PRE_TEXT',
              executionEnded: true,
              resourceState: 'resources_released',
            };
          },
          async cancelTurn() { return { cancelled: true, cooperative: true }; },
          async respondControl() { return { accepted: true, state: 'resolved' as const }; },
          async close() { return undefined; },
        };
      },
    };
    hostServer.getSessionRegistry().register(hostDriver, { replace: true });
    await hostServer.start();
    cleanups.push(() => hostServer.close());

    const makeRefusingLocalDriver = (): ProviderDriver => ({
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: STANDIN_CAPS,
      async respondControl() { return { accepted: true, state: 'resolved' as const }; },
      async renameTitle(_sid: string, title: string) { return { synced: true, title }; },
      async openSession() {
        throw new Error('Expected runtime-host route, not in-process local driver.');
      },
    });

    const bootContext = async () => {
      const config = loadConfig({
        repoRoot: root,
        dataDir,
        vaultPath: path.join(root, 'missing-vault'),
        roots: [root],
        providers: { allowManagedSessions: true },
      });
      const ctx = createContext(config, {
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { processHost: false, providerV3: true, runtimeHost: true },
        nativeHostsOptions: {
          runtimeHostOptions: {
            dataDir,
            attachExisting: { endpoint, authToken },
          },
          providerV3Options: {
            preferRuntimeHost: true,
            allowPhase0LocalFallback: false,
          },
          skipDefaultV3Drivers: true,
        },
      });
      void ctx.rooms.stop();
      await ctx.nativeHosts!.start();
      ctx.nativeHosts!.providerV3!.registerDriver(makeRefusingLocalDriver(), { replace: true });
      return ctx;
    };

    const runScenario = async (mode: 'nopre' | 'partial') => {
      const gate = makeGate(mode);
      const ctx1 = await bootContext();
      cleanups.push(async () => {
        await ctx1.agents.managed?.shutdown().catch(() => undefined);
        await ctx1.nativeHosts?.stop().catch(() => undefined);
      });
      const managed1 = ctx1.agents.managed!;

      const sess = managed1.create({
        idempotencyKey: `t1-detach-sess-${mode}`,
        provider: 'claude',
        title: `Detach Dedupe ${mode}`,
        config: {
          model: 'claude-sonnet-4-5',
          policy: 'workspace',
          access: 'restricted',
          trustRuntime: true,
        },
      });

      let sawPreChunk!: () => void;
      const sawPreChunkP = new Promise<void>((r) => { sawPreChunk = r; });
      const offLive = managed1.onLive((msg) => {
        if (msg.kind === 'event' && msg.event.kind === 'text' && msg.event.text.includes('BEFORE_DETACH_PART')) {
          sawPreChunk();
        }
      });

      await managed1.send(sess.id, {
        idempotencyKey: `t1-detach-send-${mode}`,
        text: mode === 'partial' ? 'CASE_PARTIAL' : 'CASE_NOPRE',
      });
      await gate.started;
      if (mode === 'partial') {
        await sawPreChunkP;
      }
      offLive();

      // Pause Boot 1's shutdown flush right after `detachedHosted = true` is set, release the host turn
      // so it finishes while Boot 1 is mid-detach (exercising service.ts:2653-2659!), wait deterministically
      // for the host turn to finish and deliver over local IPC, then let shutdown flush and finish.
      const origFlush = managed1.flush.bind(managed1);
      let releasedDuringDetach = false;
      (managed1 as unknown as { flush: typeof origFlush }).flush = async () => {
        if (!releasedDuringDetach) {
          releasedDuringDetach = true;
          gate.release();
          await gate.finished;
          // Allow the host's terminal IPC frame to reach Boot 1 before flushing.
          await new Promise((r) => setTimeout(r, 80));
        }
        return origFlush();
      };

      await managed1.shutdown({ preserveHosted: true });
      ctx1.nativeHosts!.runtimeHostClient!.disconnect();
      await ctx1.nativeHosts!.stop({ preserveHosts: true });

      // Boot 2: reload from disk and reattach hosted turns.
      const ctx2 = await bootContext();
      cleanups.push(async () => {
        await ctx2.agents.managed?.shutdown().catch(() => undefined);
        await ctx2.nativeHosts?.stop().catch(() => undefined);
      });
      const managed2 = ctx2.agents.managed!;
      const reattachSummary = await managed2.reattachHostedTurns();
      expect(reattachSummary.reattached).toBeGreaterThanOrEqual(1);

      const snap = managed2.snapshot(sess.id);
      const textEvents = snap.events.filter((e) => e.kind === 'text');
      const fullText = textEvents.map((e) => e.text).join('');
      const sendActions = snap.actions.filter((a) => a.kind === 'send');
      expect(sendActions).toHaveLength(1);
      expect(sendActions[0]!.terminalResult?.state).toBe('finished');

      if (mode === 'nopre') {
        expect(fullText).toBe('DETACH_FINISH_NO_PRE_TEXT');
        expect(fullText.split('DETACH_FINISH_NO_PRE_TEXT').length - 1).toBe(1);
      } else {
        expect(fullText).toBe('BEFORE_DETACH_PART DURING_DETACH_PART');
        expect(fullText.split('BEFORE_DETACH_PART').length - 1).toBe(1);
        expect(fullText.split('DURING_DETACH_PART').length - 1).toBe(1);
      }

      await managed2.shutdown({ preserveHosted: true });
      ctx2.nativeHosts!.runtimeHostClient!.disconnect();
      await ctx2.nativeHosts!.stop({ preserveHosts: true });
    };

    await runScenario('nopre');
    await runScenario('partial');
  }, 60_000);

  it('Item 6: ManagedSessions invokes optional agentRegistryShadow hook safely without breaking JSON truth', async () => {
    const root = mkTemp('lattice-t1-reg-hook-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      roots: [root],
      providers: { allowManagedSessions: true },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: false },
    });
    void ctx.rooms.stop();
    cleanups.push(() => ctx.agents.managed?.shutdown());

    const events: Array<{ kind: string; id: string; title: string }> = [];
    const hook: ManagedAgentRegistryHook = {
      onSessionMutation(ev) {
        events.push({ kind: ev.kind, id: ev.session.id, title: ev.session.title });
      },
      projectReadSession(s) {
        return { ...s, title: `[projected] ${s.title}` };
      },
    };
    const managed = ctx.agents.managed!;
    (managed as unknown as { deps: { agentRegistryShadow?: ManagedAgentRegistryHook } }).deps.agentRegistryShadow = hook;

    const created = managed.create({
      idempotencyKey: 'hook-sess-1',
      provider: 'claude',
      title: 'Initial Title',
      config: { model: 'claude-sonnet-4-5', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    managed.configure(created.id, created.configVersion, {
      ...created.config,
      model: 'claude-opus-4-5',
    });
    await managed.rename(created.id, 'Renamed Title');
    managed.archive(created.id);
    managed.unarchive(created.id);

    expect(events.map((e) => e.kind)).toEqual(['create', 'configure', 'rename', 'archive', 'unarchive']);
    expect(managed.get(created.id).title).toBe('Renamed Title');
    expect(managed.list().find((s) => s.id === created.id)?.title).toBe('[projected] Renamed Title');
    expect(managed.snapshot(created.id).session.title).toBe('[projected] Renamed Title');

    // Throwing hook must never break ManagedSessions reads or writes.
    (managed as unknown as { deps: { agentRegistryShadow?: ManagedAgentRegistryHook } }).deps.agentRegistryShadow = {
      onSessionMutation() { throw new Error('shadow write failure'); },
      projectReadSession() { throw new Error('shadow read failure'); },
    };
    expect(managed.list().find((s) => s.id === created.id)?.title).toBe('Renamed Title');
    expect(managed.snapshot(created.id).session.title).toBe('Renamed Title');
    await expect(managed.rename(created.id, 'Still Works')).resolves.toMatchObject({ title: 'Still Works' });
  });
});
