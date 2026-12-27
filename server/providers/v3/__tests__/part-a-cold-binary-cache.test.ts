import { fixtureInventory, fixtureSetup } from './codex-inventory.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../../../app.js';
import { loadConfig } from '../../../config.js';
import { clearResolvedBinaryCache, type ResolvedBinary } from '../../common.js';
import type { ClaudeAuthRoute } from '../../../agents/managed/claude-preflight.js';
import type {
  ClaudeQueryFactory,
  ClaudeQueryHandle,
  ClaudeQueryLaunchOptions,
  CodexRpcConnection,
  CodexTransportSpawnSpec,
} from '../index.js';

const API_KEY_ROUTE: ClaudeAuthRoute = {
  apiProvider: 'firstParty',
  apiKeySource: 'ANTHROPIC_API_KEY',
};

function makeFakeClaudeQueryFactory(onLaunch: (opts: ClaudeQueryLaunchOptions) => void): ClaudeQueryFactory {
  return async (input, options: ClaudeQueryLaunchOptions): Promise<ClaudeQueryHandle> => {
    onLaunch(options);
    const queue: Array<Record<string, unknown>> = [];
    let notify: (() => void) | undefined;
    let done = false;
    const push = (msg: Record<string, unknown>) => {
      queue.push(msg);
      notify?.();
      notify = undefined;
    };
    void (async () => {
      for await (const userMsg of input) {
        push({
          type: 'system',
          subtype: 'init',
          session_id: 'native-cold-1',
          permissionMode: 'default',
          apiKeySource: 'ANTHROPIC_API_KEY',
          tools: options.tools,
          skills: [],
          plugins: [],
          mcp_servers: [],
        });
        push({
          type: 'result',
          subtype: 'success',
          terminal_reason: 'completed',
          user_message_uuid: userMsg.uuid,
          result: 'ok',
        });
      }
    })();
    return {
      async accountInfo() {
        return { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' };
      },
      async close() {
        done = true;
        notify?.();
      },
      async *[Symbol.asyncIterator]() {
        while (!done || queue.length > 0) {
          if (queue.length > 0) yield queue.shift()!;
          else await new Promise<void>((r) => { notify = r; });
        }
      },
    };
  };
}

function makeFakeCodexTransportFactory(onSpawn: (spec: CodexTransportSpawnSpec) => void) {
  return async (spec: CodexTransportSpawnSpec): Promise<CodexRpcConnection> => {
    onSpawn(spec);
    let closed = false;
    const notifHandlers = new Set<(method: string, params: any) => void>();
    return {
      pid: 999991,
      poolKey: spec.poolKey,
      async request(method: string, _params?: unknown, _timeoutMs?: number, onWritten?: () => void) {
        if (method === 'initialize') return { userAgent: 'codex/0.99.0' };
        const inventory = fixtureInventory(method, _params);
        if (inventory) return inventory;
        if (method === 'mcpServerStatus/list') return { data: [] };
        if (method === 'config/read') return { config: { mcp_servers: {} } };
        if (method === 'thread/start') return { thread: { id: 'source-cold', historyMode: 'paginated', ephemeral: false } };
        if (method === 'thread/unsubscribe' || method === 'thread/name/set') return {};
        if (method === 'thread/fork') {
          return {
            model: 'gpt-5.4',
            thread: { id: 'thr-cold-1', historyMode: 'paginated', ephemeral: false, attachedToThreadId: 'source-cold', forkedFromId: 'source-cold' },
            sandbox: { type: 'readOnly' },
            approvalPolicy: 'on-request',
            approvalsReviewer: 'user',
          };
        }
        if (method === 'turn/start') {
          onWritten?.();
          queueMicrotask(() => {
            for (const h of notifHandlers) {
              h('turn/completed', {
                threadId: 'thr-cold-1',
                turn: { id: 'turn-cold-1', status: 'completed' },
              });
            }
          });
          return { turn: { id: 'turn-cold-1' } };
        }
        return {};
      },
      async notify() {},
      async respond() {},
      async respondError() {},
      onNotification(h) {
        notifHandlers.add(h);
        return () => notifHandlers.delete(h);
      },
      onServerRequest() { return () => undefined; },
      onExit() { return () => undefined; },
      isClosed() { return closed; },
      async close() { closed = true; },
    };
  };
}

describe('Part A Follow-up A — Cold binary cache awaits off-thread refresh on first V3 turn', () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    clearResolvedBinaryCache();
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => undefined);
    }
    while (dirs.length) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ProviderRegistry.resolveAsync awaits refreshBinaryAsync when cold, serves fresh cache when warm, and refreshes in background when expired', async () => {
    const root = mkTemp('lattice-cold-reg-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const fakeBinPath = path.join(root, 'my-claude-bin.exe');
    fs.writeFileSync(fakeBinPath, 'fake', 'utf8');
    const resolvedFake: ResolvedBinary = { path: fakeBinPath, needsShell: false };

    const cfg = loadConfig({
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      providers: { claudeBinary: 'cold-test-claude-bare' },
    });
    const ctx = createContext(cfg, { seedReal: false, discoverVault: false });
    void ctx.rooms.stop();
    cleanups.push(() => ctx.agents.managed?.shutdown());

    const syncSpy = vi.spyOn(ctx.providers, 'resolve');
    const internals = ctx.providers as unknown as {
      binaries: Map<string, { at: number; bin?: ResolvedBinary }>;
      resolveAsync: (provider: 'claude' | 'codex') => Promise<ResolvedBinary | undefined>;
    };
    const key = 'claude\u0000cold-test-claude-bare';
    let refreshCalls = 0;
    vi.spyOn(ctx.providers, 'refreshBinaryAsync').mockImplementation(async () => {
      refreshCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      internals.binaries.set(key, { at: Date.now(), bin: resolvedFake });
      return resolvedFake;
    });

    // 1. Cold cache: MUST await refreshBinaryAsync and return resolvedFake (never undefined, never sync resolve).
    const r1 = await internals.resolveAsync('claude');
    expect(r1).toEqual(resolvedFake);
    expect(refreshCalls).toBe(1);
    expect(syncSpy).not.toHaveBeenCalled();

    // 2. Warm cache (< 60s): returns immediately without calling refreshBinaryAsync again.
    const r2 = await internals.resolveAsync('claude');
    expect(r2).toEqual(resolvedFake);
    expect(refreshCalls).toBe(1);

    // 3. Warm-but-expired (>= 60s): returns cached hit immediately and kicks off background refresh.
    internals.binaries.set(key, { at: Date.now() - 61_000, bin: resolvedFake });
    const r3 = await internals.resolveAsync('claude');
    expect(r3).toEqual(resolvedFake);
    expect(refreshCalls).toBe(2);
    expect(syncSpy).not.toHaveBeenCalled();
  });

  it('first Claude V3 turn with cold registry and bare "claude" awaits off-thread refresh and uses installed binary (never bundled fallback)', async () => {
    const root = mkTemp('lattice-cold-claude-bare-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const installedExe = path.join(root, 'installed-claude.exe');
    fs.writeFileSync(installedExe, 'fake', 'utf8');

    const launched: ClaudeQueryLaunchOptions[] = [];
    const cfg = loadConfig({
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      providers: {
        claudeBinary: 'claude',
        claudeManagedAuth: 'api-key-approved',
        allowManagedSessions: true,
      },
    });
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true },
      nativeHostsOptions: {
        defaultV3DriversOptions: {
          claude: {
            env: { ANTHROPIC_API_KEY: 'test-key-standin' },
            queryFactory: makeFakeClaudeQueryFactory((opts) => launched.push(opts)),
          },
        },
      },
    });
    void ctx.rooms.stop();
    cleanups.push(async () => {
      await ctx.agents.managed?.shutdown();
      await ctx.nativeHosts?.stop();
    });

    // Ensure cache is cold and mock async off-thread resolution.
    const internals = ctx.providers as unknown as {
      binaries: Map<string, { at: number; bin?: ResolvedBinary }>;
      refreshing: Map<string, Promise<ResolvedBinary | undefined>>;
    };
    await Promise.allSettled([...internals.refreshing.values()]);
    internals.binaries.clear();
    internals.refreshing.clear();
    clearResolvedBinaryCache('claude');
    const refreshSpy = vi.spyOn(ctx.providers, 'refreshBinaryAsync').mockImplementation(async (provider) => {
      if (provider !== 'claude') return undefined;
      await new Promise((r) => setTimeout(r, 15));
      const bin: ResolvedBinary = { path: installedExe, needsShell: false };
      internals.binaries.set('claude\u0000claude', { at: Date.now(), bin });
      return bin;
    });

    const facade = ctx.nativeHosts!.providerV3!;
    await facade.openOrResume({
      sessionId: 'sess-cold-claude-bare',
      provider: 'claude',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
      metadata: {
        policyContext: {
          cwd: root,
          config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
          route: API_KEY_ROUTE,
        },
      },
    });
    const res = await facade.sendTurn({
      operationId: 'op-cold-claude-1',
      orderingScope: 'sess-cold-claude-bare',
      sessionId: 'sess-cold-claude-bare',
      fencingEpoch: 1,
      text: 'hello',
    });
    expect(res.result.state).toBe('finished');
    expect(refreshSpy).toHaveBeenCalledWith('claude');
    expect(launched).toHaveLength(1);
    expect(launched[0]!.binary.kind).toBe('installed');
    expect(launched[0]!.binary.path).toBe(installedExe);
    await facade.closeSession('sess-cold-claude-bare');
  });

  it('first Claude V3 turn with cold registry and bare configured name ("my-custom-claude") resolves via async refresh instead of failing not found', async () => {
    const root = mkTemp('lattice-cold-claude-custom-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const customExe = path.join(root, 'my-custom-claude.exe');
    fs.writeFileSync(customExe, 'fake', 'utf8');

    const launched: ClaudeQueryLaunchOptions[] = [];
    const cfg = loadConfig({
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      providers: {
        claudeBinary: 'my-custom-claude',
        claudeManagedAuth: 'api-key-approved',
        allowManagedSessions: true,
      },
    });
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true },
      nativeHostsOptions: {
        defaultV3DriversOptions: {
          claude: {
            env: { ANTHROPIC_API_KEY: 'test-key-standin' },
            queryFactory: makeFakeClaudeQueryFactory((opts) => launched.push(opts)),
          },
        },
      },
    });
    void ctx.rooms.stop();
    cleanups.push(async () => {
      await ctx.agents.managed?.shutdown();
      await ctx.nativeHosts?.stop();
    });

    const internals = ctx.providers as unknown as {
      binaries: Map<string, { at: number; bin?: ResolvedBinary }>;
      refreshing: Map<string, Promise<ResolvedBinary | undefined>>;
    };
    await Promise.allSettled([...internals.refreshing.values()]);
    internals.binaries.clear();
    internals.refreshing.clear();
    clearResolvedBinaryCache('my-custom-claude');
    const refreshSpy = vi.spyOn(ctx.providers, 'refreshBinaryAsync').mockImplementation(async (provider) => {
      if (provider !== 'claude') return undefined;
      await new Promise((r) => setTimeout(r, 15));
      const bin: ResolvedBinary = { path: customExe, needsShell: false };
      internals.binaries.set('claude\u0000my-custom-claude', { at: Date.now(), bin });
      return bin;
    });

    const facade = ctx.nativeHosts!.providerV3!;
    await facade.openOrResume({
      sessionId: 'sess-cold-claude-custom',
      provider: 'claude',
      cwd: root,
      visibility: 'durable',
      confinement: 'project-restricted',
      metadata: {
        policyContext: {
          cwd: root,
          config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
          route: API_KEY_ROUTE,
        },
      },
    });
    const res = await facade.sendTurn({
      operationId: 'op-cold-claude-2',
      orderingScope: 'sess-cold-claude-custom',
      sessionId: 'sess-cold-claude-custom',
      fencingEpoch: 1,
      text: 'hello custom',
    });
    expect(res.result.state).toBe('finished');
    expect(refreshSpy).toHaveBeenCalledWith('claude');
    expect(launched).toHaveLength(1);
    expect(launched[0]!.binary.path).toBe(customExe);
    expect(launched[0]!.binary.configured).toBe(true);
    await facade.closeSession('sess-cold-claude-custom');
  });

  it('first Codex V3 turn with cold registry and bare "codex" awaits off-thread refresh and receives the resolved binary (never undefined)', async () => {
    const root = mkTemp('lattice-cold-codex-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const codexExe = path.join(root, 'codex-real.exe');
    fs.writeFileSync(codexExe, 'fake', 'utf8');

    const spawned: CodexTransportSpawnSpec[] = [];
    const cfg = loadConfig({
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      providers: {
        codexBinary: 'codex',
        allowManagedSessions: true,
      },
    });
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true },
      nativeHostsOptions: {
        defaultV3DriversOptions: {
          codex: {
            confinedSetup: fixtureSetup,
            transportFactory: makeFakeCodexTransportFactory((spec) => spawned.push(spec)),
            schemaValidator: async () => ({ version: '0.99.0' }),
          },
        },
      },
    });
    void ctx.rooms.stop();
    cleanups.push(async () => {
      await ctx.agents.managed?.shutdown();
      await ctx.nativeHosts?.stop();
    });

    const internals = ctx.providers as unknown as {
      binaries: Map<string, { at: number; bin?: ResolvedBinary }>;
      refreshing: Map<string, Promise<ResolvedBinary | undefined>>;
    };
    await Promise.allSettled([...internals.refreshing.values()]);
    internals.binaries.clear();
    internals.refreshing.clear();
    clearResolvedBinaryCache('codex');
    const refreshSpy = vi.spyOn(ctx.providers, 'refreshBinaryAsync').mockImplementation(async (provider) => {
      if (provider !== 'codex') return undefined;
      await new Promise((r) => setTimeout(r, 15));
      const bin: ResolvedBinary = { path: codexExe, needsShell: false };
      internals.binaries.set('codex\u0000codex', { at: Date.now(), bin });
      return bin;
    });

    const facade = ctx.nativeHosts!.providerV3!;
    await facade.openOrResume({
      sessionId: 'sess-cold-codex',
      provider: 'codex',
      cwd: root,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'gpt-5.4', policy: 'review', trustRuntime: false },
    });
    const res = await facade.sendTurn({
      operationId: 'op-cold-codex-1',
      orderingScope: 'sess-cold-codex',
      sessionId: 'sess-cold-codex',
      fencingEpoch: 1,
      text: 'hello codex',
    });
    expect(res.result.state).toBe('finished');
    expect(refreshSpy).toHaveBeenCalledWith('codex');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.binary?.path).toBe(codexExe);
    await facade.closeSession('sess-cold-codex');
  });
});
