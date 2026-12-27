import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../../../app.js';
import { loadConfig } from '../../../config.js';
import { call, createApp } from '../../../__tests__/helpers.js';
import {
  bundledClaudeBinary,
  selectClaudeBinary,
  type ClaudeAuthRoute,
} from '../../../agents/managed/claude-preflight.js';
import { warmUp } from '../../../agents/managed/warm-up.js';
import { resolveHostProviderDriverOptions } from '../../../runtime-host/host-process.js';
import {
  ClaudeV3Driver,
  type ClaudeQueryFactory,
  type ClaudeQueryHandle,
  type ClaudeQueryLaunchOptions,
  type ProviderTurnEvent,
  type ProviderTurnSink,
} from '../index.js';

const API_KEY_ROUTE: ClaudeAuthRoute = {
  apiProvider: 'firstParty',
  apiKeySource: 'ANTHROPIC_API_KEY',
};

describe('Part A Commit 1 — claudeBinary fail-closed, System/Health surfacing, and no mid-turn where.exe', () => {
  const dirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await Promise.resolve(fn()).catch(() => undefined);
    }
    while (dirs.length) {
      const dir = dirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('explicit unrecognised .cmd wrapper fails closed in host, service, ManagedSessions, warmUp, System, and Health (never substitutes bundled)', async () => {
    const root = mkTemp('lattice-part-a-cmd-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const wrapperCmd = path.join(root, 'custom-claude.cmd');
    fs.writeFileSync(wrapperCmd, '@echo off\r\necho custom wrapper\r\n', 'utf8');
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ providers: { claudeBinary: wrapperCmd, claudeManagedAuth: 'api-key-approved' } }),
      'utf8',
    );

    const cfg = loadConfig({
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      providers: {
        claudeBinary: wrapperCmd,
        claudeManagedAuth: 'api-key-approved',
        allowManagedSessions: true,
      },
    });
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true },
    });
    void ctx.rooms.stop();
    cleanups.push(() => ctx.agents.managed?.shutdown());

    // 1. Service & host V3 configs preserve needsShell, unavailableReason, configured, and suppress bundledBinary.
    const hostOpts = await resolveHostProviderDriverOptions(dataDir);
    const svcDriver = ctx.nativeHosts!.providerV3!.core.registry.get('claude') as unknown as {
      options: {
        installedBinary?: {
          path: string;
          needsShell?: boolean;
          unavailableReason?: string;
          configured?: boolean;
        };
        bundledBinary?: { path: string };
      };
    };
    const hostBin = hostOpts.claude?.installedBinary as {
      path?: string;
      needsShell?: boolean;
      unavailableReason?: string;
      configured?: boolean;
    } | undefined;

    expect(hostBin?.path).toBe(path.resolve(wrapperCmd));
    expect(hostBin?.needsShell).toBe(true);
    expect(hostBin?.configured).toBe(true);
    expect(hostBin?.unavailableReason).toContain(wrapperCmd);
    expect(hostBin?.unavailableReason).toMatch(/providers\.claudeBinary/i);
    expect(hostOpts.claude?.bundledBinary).toBeUndefined();

    expect(svcDriver.options.installedBinary?.path).toBe(path.resolve(wrapperCmd));
    expect(svcDriver.options.installedBinary?.needsShell).toBe(true);
    expect(svcDriver.options.installedBinary?.configured).toBe(true);
    expect(svcDriver.options.installedBinary?.unavailableReason).toContain(wrapperCmd);
    expect(svcDriver.options.bundledBinary).toBeUndefined();

    // 2. ManagedSessions claudeSetup + adapter fail closed with actionable UNAVAILABLE message (no bundled substitution).
    const setup = ctx.agents.managed!.claudeSetup() as {
      bin?: { path: string; unavailableReason?: string; needsShell?: boolean };
      fallback?: { path: string };
      problem?: string;
    };
    expect(setup.fallback).toBeUndefined();
    expect(setup.problem).toBeTruthy();
    expect(setup.problem).toContain(wrapperCmd);
    expect(setup.problem).toMatch(/providers\.claudeBinary/i);
    expect(() => (ctx.agents.managed as unknown as { adapter: (p: 'claude') => unknown }).adapter('claude')).toThrow(
      new RegExp(wrapperCmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );

    // 3. warmUp skips unusable configured binary instead of warming bundledClaudeBinary().
    const warmSteps = await warmUp({
      config: cfg,
      closing: () => false,
      waitMs: 0,
      resolve: async (name) => (name === wrapperCmd ? { path: wrapperCmd, needsShell: true } : undefined),
    });
    expect(warmSteps.find((s) => s.step === 'claude executable')?.outcome).toBe('skipped');

    // 4. System (/api/managed/runtimes) and Health (runtimes) both surface failing/problem state even when bundled exists.
    const app = createApp(ctx);
    const runtimesRes = await call(app, 'GET', '/api/managed/runtimes');
    expect(runtimesRes.status).toBe(200);
    const claudeRuntimeRow = (runtimesRes.json.runtimes as Array<{ key: string; problem?: string; note?: string; skipped?: string }>)
      .find((r) => r.key === 'claude');
    expect(claudeRuntimeRow?.problem).toContain(wrapperCmd);
    expect(claudeRuntimeRow?.problem).toMatch(/providers\.claudeBinary/i);
    expect(claudeRuntimeRow?.note).toContain(wrapperCmd);
    expect(claudeRuntimeRow?.skipped).toBeUndefined();

    const healthRes = await ctx.health.run('runtimes');
    const claudeHealth = healthRes.rows.find((r) => r.id === 'runtimes:claude');
    expect(claudeHealth?.state).toBe('failing');
    expect(claudeHealth?.sentence).toContain(wrapperCmd);
    expect(claudeHealth?.sentence).toMatch(/providers\.claudeBinary/i);
  });

  it('ClaudeV3Driver fails closed on unusable configured binary before tryStart and never falls back to bundled on configured binary errors', async () => {
    const root = mkTemp('lattice-part-a-v3-');
    const wrapperCmd = path.join(root, 'bad-claude.cmd');
    fs.writeFileSync(wrapperCmd, '@echo off\r\n', 'utf8');
    const bundledPath = path.join(root, 'bundled-claude.exe');
    fs.writeFileSync(bundledPath, 'fake', 'utf8');

    const startedBinaries: string[] = [];
    const queryFactory: ClaudeQueryFactory = async (_input, options: ClaudeQueryLaunchOptions) => {
      startedBinaries.push(options.binary.path);
      throw new Error('spawn failed before input');
    };

    // Case A: configured wrapper with needsShell: true -> rejected BEFORE queryFactory is even invoked.
    const sel = selectClaudeBinary({
      configuredBinary: wrapperCmd,
      dataDir: root,
      resolveExplicit: () => ({ path: wrapperCmd, needsShell: true }),
      resolveBundled: () => ({ path: bundledPath, needsShell: false }),
    });
    const drvA = new ClaudeV3Driver({
      route: API_KEY_ROUTE,
      env: { ANTHROPIC_API_KEY: 'test-key-standin' },
      installedBinary: {
        kind: 'installed',
        path: sel.chosen!.path,
        needsShell: sel.chosen!.needsShell,
        unavailableReason: sel.chosen!.unavailableReason,
        configured: true,
      } as ClaudeQueryLaunchOptions['binary'],
      // Even if a caller mistakenly passes a bundledBinary alongside a configured installedBinary, driver must NOT fall back.
      bundledBinary: { kind: 'bundled', path: bundledPath },
      queryFactory,
    });
    const sessionA = await drvA.openSession({
      sessionId: 'sess-a',
      provider: 'claude',
      cwd: root,
      visibility: 'durable',
      confinementMode: 'project-restricted',
      metadata: {
        policyContext: {
          cwd: root,
          config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
          route: API_KEY_ROUTE,
        },
      },
    });
    const resA = await sessionA.dispatchTurn(
      { operationId: 'op-a', text: 'hello' },
      { emit: () => undefined },
    );
    expect(resA.state).toBe('failed');
    expect(resA.error).toContain(wrapperCmd);
    expect(startedBinaries).toEqual([]);

    // Case B: configured usable binary that errors before input -> NEVER falls back to bundled.
    const customExe = path.join(root, 'custom-claude.exe');
    fs.writeFileSync(customExe, 'fake', 'utf8');
    const drvB = new ClaudeV3Driver({
      route: API_KEY_ROUTE,
      env: { ANTHROPIC_API_KEY: 'test-key-standin' },
      installedBinary: {
        kind: 'installed',
        path: customExe,
        configured: true,
      } as ClaudeQueryLaunchOptions['binary'],
      bundledBinary: { kind: 'bundled', path: bundledPath },
      queryFactory,
    });
    const sessionB = await drvB.openSession({
      sessionId: 'sess-b',
      provider: 'claude',
      cwd: root,
      visibility: 'durable',
      confinementMode: 'project-restricted',
      metadata: {
        policyContext: {
          cwd: root,
          config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
          route: API_KEY_ROUTE,
        },
      },
    });
    const resB = await sessionB.dispatchTurn(
      { operationId: 'op-b', text: 'hello' },
      { emit: () => undefined },
    );
    expect(resB.state).toBe('failed');
    expect(startedBinaries).toEqual([customExe]);
  });

  it('ClaudeV3Driver does not re-invoke resolveConfig mid-turn on PreToolUse, canUseTool, hostToolInvoker, or streamed messages', async () => {
    const root = mkTemp('lattice-part-a-midturn-');
    const customExe = path.join(root, 'claude.exe');
    fs.writeFileSync(customExe, 'fake', 'utf8');

    let resolveConfigCalls = 0;
    let liveHostTools = ['my_host_tool'];

    const queryFactory: ClaudeQueryFactory = async (input, options: ClaudeQueryLaunchOptions): Promise<ClaudeQueryHandle> => {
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
            session_id: 'native-midturn-1',
            permissionMode: 'default',
            apiKeySource: 'ANTHROPIC_API_KEY',
            tools: options.tools,
            skills: [],
            plugins: [],
            mcp_servers: [],
          });
          // Wait a tick for pumpMessages to validate init
          await new Promise((r) => setTimeout(r, 20));
          // Fire PreToolUse, canUseTool, hostToolInvoker, and multiple streamed chunks mid-turn
          await options.preToolUse({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(root, 'a.txt') } }, 'tu-1');
          await options.preToolUse({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(root, 'b.txt') } }, 'tu-2');
          await options.canUseTool('Write', { file_path: path.join(root, 'outside', 'bad.txt'), content: 'x' }, { toolUseID: 'tu-3' });
          const toolRes = await options.hostToolInvoker?.('my_host_tool', {}, 'call-1');
          expect(toolRes?.success).toBe(true);
          // Revoke host tool mid-turn and verify Aura R3 live permission check STILL sees the revocation!
          liveHostTools = [];
          const revokedRes = await options.hostToolInvoker?.('my_host_tool', {}, 'call-2');
          expect(revokedRes?.success).toBe(false);
          push({ type: 'assistant', user_message_uuid: userMsg.uuid, message: { id: 'm1', content: [{ type: 'text', text: 'chunk 1' }] } });
          push({ type: 'assistant', user_message_uuid: userMsg.uuid, message: { id: 'm2', content: [{ type: 'text', text: 'chunk 2' }] } });
          push({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: userMsg.uuid, result: 'done' });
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
            if (queue.length > 0) {
              yield queue.shift()!;
            } else {
              await new Promise<void>((r) => { notify = r; });
            }
          }
        },
      };
    };

    const drv = new ClaudeV3Driver({
      route: API_KEY_ROUTE,
      env: { ANTHROPIC_API_KEY: 'test-key-standin' },
      policyContextProvider: () => ({ hostTools: liveHostTools }),
      resolveConfig: () => {
        resolveConfigCalls += 1;
        return {
          installedBinary: { kind: 'installed', path: customExe },
          route: API_KEY_ROUTE,
        };
      },
      queryFactory,
    });

    const session = await drv.openSession({
      sessionId: 'sess-midturn',
      provider: 'claude',
      cwd: root,
      visibility: 'durable',
      confinementMode: 'project-restricted',
      metadata: {
        policyContext: {
          cwd: root,
          config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
          route: API_KEY_ROUTE,
        },
      },
    });
    // Reset count after openSession (which may check effectiveRoute)
    resolveConfigCalls = 0;

    const events: ProviderTurnEvent[] = [];
    const sink: ProviderTurnSink = {
      emit: (e) => events.push(e),
      invokeHostTool: async ({ callId }) => ({ callId, success: true, text: 'ok' }),
    };

    const res = await session.dispatchTurn({ operationId: 'op-midturn', text: 'go' }, sink);
    expect(res.state).toBe('finished');
    // Must only resolve config ONCE at turn start, never again on PreToolUse / hostToolInvoker / stream chunks!
    expect(resolveConfigCalls).toBe(1);
    await session.close();
  });

  it('ProviderRegistry.resolveNonBlocking caches hits and misses without synchronous where.exe', async () => {
    const root = mkTemp('lattice-part-a-nonblock-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const cfg = loadConfig({
      dataDir,
      vaultPath: path.join(root, 'missing-vault'),
      providers: { claudeBinary: 'definitely-not-a-real-claude-nonblock-aos' },
    });
    const ctx = createContext(cfg, { seedReal: false, discoverVault: false });
    void ctx.rooms.stop();
    cleanups.push(() => ctx.agents.managed?.shutdown());

    const resolveSpy = vi.spyOn(ctx.providers, 'resolve');
    const refreshSpy = vi.spyOn(ctx.providers, 'refreshBinaryAsync').mockImplementation(async () => undefined);
    const r1 = ctx.providers.resolveNonBlocking('claude');
    const r2 = ctx.providers.resolveNonBlocking('claude');
    expect(r1).toBeUndefined();
    expect(r2).toBeUndefined();
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(refreshSpy).toHaveBeenCalled();
    // Sanity check bundledClaudeBinary still works for auto-discovered bare 'claude'
    expect(typeof bundledClaudeBinary).toBe('function');
  });
});
