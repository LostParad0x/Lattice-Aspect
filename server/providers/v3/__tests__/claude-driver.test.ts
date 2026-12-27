import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderControlRequest, ProviderTurnEvent, ProviderTurnSink } from '../contract.js';
import { RuntimeHostServer } from '../../../runtime-host/host-process.js';
import { SupervisedRuntimeHostClient } from '../../../runtime-host/supervised-client.js';
import { ManagedRuntimeHostAdapter } from '../../../runtime-host/managed-adapter.js';
import { ProviderV3Facade } from '../facade.js';
import { CardAndApprovalManager, IdentityRules } from '../core.js';
import { ProviderRegistry } from '../registry.js';
import {
  CLAUDE_TOOL_SEARCH,
  CLAUDE_UNCHECKED_FILE_RESULT,
  ClaudeV3Driver,
  buildClaudeChildEnv,
  claudeExpectedSkillName,
  claudeFileResult,
  evaluateClaudeToolPolicy,
  isNetworkDestinationCovered,
  toV1ClaudeRuntimeSpec,
  type ClaudeBackgroundShellHandoff,
  type ClaudeMcpServerStatus,
  type ClaudeQueryFactory,
  type ClaudeQueryHandle,
  type ClaudeQueryLaunchOptions,
  type ClaudeSdkUserMessage,
} from '../drivers/claude-driver.js';
import type { ClaudeAuthRoute } from '../../../agents/managed/claude-preflight.js';
import { KEPT_FULL } from '../../../agents/managed/kept-processes.js';

const STANDIN_CLAUDE_ROUTE: ClaudeAuthRoute = {
  apiProvider: 'firstParty',
  credential: 'subscription-oauth',
  selection: 'claude.ai',
};

const DEFAULT_STANDIN_ACCOUNT = {
  apiProvider: 'firstParty',
  apiKeySource: 'none',
  tokenSource: 'none',
} as const;

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-claude-v3-test-'));
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'hello world\n', 'utf8');
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=placeholder\n', 'utf8');
  return dir;
}

interface StandInClaudeTurnPlan {
  readonly onMessage: (
    msg: ClaudeSdkUserMessage,
    emit: (event: any) => void,
    options: ClaudeQueryLaunchOptions,
    closeStream: () => void,
  ) => Promise<void> | void;
}

function createStandInClaudeFactory(
  plans: readonly StandInClaudeTurnPlan[],
  opts: {
    readonly failInstalledOnce?: boolean;
    readonly initTools?: readonly string[];
    readonly initSkills?: readonly string[];
    readonly initPlugins?: readonly string[];
    readonly mcpStatuses?: readonly ClaudeMcpServerStatus[][];
    readonly sessionNativeId?: string;
    readonly accountInfo?: { readonly apiProvider?: string; readonly apiKeySource?: string; readonly tokenSource?: string } | null;
    readonly initApiKeySource?: string | null;
    readonly onAdopt?: () => void;
  } = {},
) {
  const launches: ClaudeQueryLaunchOptions[] = [];
  let planIdx = 0;
  let installedFailed = false;
  let statusCall = 0;

  const factory: ClaudeQueryFactory = async (input, launchOptions) => {
    launches.push(launchOptions);
    if (opts.failInstalledOnce && launchOptions.binary.kind === 'installed' && !installedFailed) {
      installedFailed = true;
      launchOptions.onStderrLine('error: unknown option --strict-mcp-config');
      throw new Error('Installed Claude CLI exited before init');
    }

    const outQueue: any[] = [];
    const waiters: Array<(res: IteratorResult<any>) => void> = [];
    let closed = false;
    let initSent = false;

    const push = (event: any) => {
      if (closed) return;
      const w = waiters.shift();
      if (w) w({ value: event, done: false });
      else outQueue.push(event);
    };

    const closeStream = () => {
      if (closed) return;
      closed = true;
      while (waiters.length > 0) waiters.shift()!({ value: undefined, done: true });
    };

    let lastUserUuid: string | undefined;
    const effectiveAccount = opts.accountInfo === undefined ? DEFAULT_STANDIN_ACCOUNT : opts.accountInfo;
    const effectiveInitApiKeySource = opts.initApiKeySource === undefined
      ? (effectiveAccount?.apiKeySource ?? 'none')
      : opts.initApiKeySource;

    void (async () => {
      for await (const userMsg of input) {
        if (closed) break;
        lastUserUuid = userMsg.uuid;
        if (!initSent) {
          initSent = true;
          push({
            type: 'system',
            subtype: 'init',
            session_id: opts.sessionNativeId ?? 'claude-native-session-1',
            permissionMode: 'default',
            ...(effectiveInitApiKeySource !== null ? { apiKeySource: effectiveInitApiKeySource } : {}),
            tools: opts.initTools ?? launchOptions.tools,
            skills: opts.initSkills ?? [],
            plugins: opts.initPlugins?.map(name => ({ name })) ?? [],
            mcp_servers: [],
          });
          // Let pumpMessages receive and validate `system/init` before tool callbacks fire.
          await new Promise((r) => setImmediate(r));
        }
        const plan = plans[planIdx++] ?? plans[plans.length - 1];
        if (plan) {
          await plan.onMessage(userMsg, push, launchOptions, closeStream);
        }
      }
      closeStream();
    })();

    const handle: ClaudeQueryHandle = {
      pid: 60_000 + launches.length,
      generation: launchOptions.generation,
      binary: launchOptions.binary,
      accountInfo: effectiveAccount !== null ? async () => effectiveAccount : undefined,
      initializationResult: async () => ({ commands: (opts.initSkills ?? []).map(name => ({ name })) }),
      adopt: opts.onAdopt ? () => { opts.onAdopt!(); } : undefined,
      mcpServerStatus: opts.mcpStatuses
        ? async () => {
          const list = opts.mcpStatuses![Math.min(statusCall, opts.mcpStatuses!.length - 1)]!;
          statusCall += 1;
          return list;
        }
        : undefined,
      interrupt: async () => {
        push({
          type: 'result',
          subtype: 'error_during_execution',
          terminal_reason: 'aborted_tools',
          user_message_uuid: lastUserUuid,
        });
        return { still_queued: [] };
      },
      close: async () => {
        closeStream();
      },
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (outQueue.length > 0) return Promise.resolve({ value: outQueue.shift()!, done: false });
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise<IteratorResult<any>>((resolve) => waiters.push(resolve));
        },
      }),
    };
    return handle;
  };

  return { factory, launches };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* cleanup */ }
  }
});

describe('ClaudeV3Driver (Wave 2)', () => {
  it('registers cleanly in ProviderRegistry with zero unimplemented capabilities', () => {
    const registry = new ProviderRegistry();
    const driver = new ClaudeV3Driver();
    const key = registry.register(driver);

    expect(key).toBe('claude');
    expect(driver.lifecycle).toBe('persistent');
    expect(driver.capabilities.fork).toBe(false);
    expect(driver.capabilities.rewind).toBe(false);
    expect(driver.capabilities.compact).toBe(false);
    expect(driver.capabilities.interactiveApprovals).toBe(true);
    expect(driver.capabilities.interactiveQuestions).toBe(true);
  });

  it('withholds user input when Stop arrives during Claude launch and uses the verified query for the next turn', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);
    const seen: string[] = [];
    const { factory, launches } = createStandInClaudeFactory([{
      onMessage: (msg, emit) => {
        seen.push(msg.uuid);
        emit({ type: 'assistant', user_message_uuid: msg.uuid, message: { id: 'ok', content: [] } });
        emit({ type: 'result', subtype: 'success', user_message_uuid: msg.uuid, terminal_reason: 'completed' });
      },
    }]);
    let began!: () => void, resume!: () => void;
    const opening = new Promise<void>(resolve => { began = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const driver = new ClaudeV3Driver({ route: STANDIN_CLAUDE_ROUTE, queryFactory: async (queue, options) => {
      began();
      await gate;
      return factory(queue, options);
    } });
    const session = await driver.openSession({ sessionId: 'early', provider: 'claude', cwd, visibility: 'durable', confinement: 'project-restricted' });
    const send = (text: string, n: number) => session.dispatchTurn({ operationId: text, orderingScope: 'same', fencingEpoch: n, text }, { emit: () => undefined });
    const first = send('one', 1);
    await opening;
    const stop = await session.cancelTurn('one', { cooperative: true });
    resume();
    expect(await first).toMatchObject({ state: 'interrupted', executionEnded: true, resourceState: 'release_pending' });
    expect(stop).toMatchObject({ cancelled: true, cooperative: true, executionEnded: false, resourcesReleased: false });
    expect((await send('two', 2)).state).toBe('finished');
    expect(seen).toEqual(['two']);
    expect(launches).toHaveLength(1);
    await session.close();
  });

  it.each(['factory', 'account', 'mcp'] as const)('joins Quit during %s before reporting exit, never writes late and can restart', async phase => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);
    const seen: string[] = [], closed: string[] = [];
    const { factory, launches } = createStandInClaudeFactory([{
      onMessage: (msg, emit) => {
        seen.push(msg.uuid);
        emit({ type: 'assistant', user_message_uuid: msg.uuid, message: { id: 'ok', content: [] } });
        emit({ type: 'result', subtype: 'success', user_message_uuid: msg.uuid, terminal_reason: 'completed' });
      },
    }]);
    let began!: () => void, resume!: () => void;
    const opening = new Promise<void>(resolve => { began = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const delay = async (at: string) => { if (at === phase) { began(); await gate; } };
    const driver = new ClaudeV3Driver({ route: STANDIN_CLAUDE_ROUTE, queryFactory: async (queue, options) => {
      const handle = await factory(queue, options);
      let exited = false;
      await delay('factory');
      return {
        ...handle,
        accountInfo: async () => { await delay('account'); return DEFAULT_STANDIN_ACCOUNT; },
        mcpServerStatus: async () => { await delay('mcp'); return []; },
        close: async () => { closed.push(options.generation); await handle.close(); exited = true; },
        hasConfirmedExit: () => exited,
      };
    } });
    const session = await driver.openSession({ sessionId: 'peer', provider: 'claude', cwd, visibility: 'durable', confinement: 'project-restricted' });
    const send = (text: string, n: number) => session.dispatchTurn({ operationId: text, orderingScope: 'same', fencingEpoch: n, text }, { emit: () => undefined });
    const first = send('peer-reply', 1);
    await opening;
    const stop = session.cancelTurn('peer-reply', { cooperative: false });
    const again = session.cancelTurn('peer-reply', { cooperative: false });
    await new Promise(resolve => setImmediate(resolve));
    resume();
    const [a, b, outcome] = await Promise.all([stop, again, first]);
    expect([a.resourcesReleased, b.resourcesReleased]).toEqual([true, true]);
    expect(outcome).toMatchObject({ state: 'interrupted', inputNotSubmitted: true, executionEnded: true, resourceState: 'resources_released' });
    expect(closed).toEqual([launches[0]!.generation]);
    expect((await send('follow-up', 2)).state).toBe('finished');
    expect(seen).toEqual(['follow-up']);
    expect(launches).toHaveLength(2);
    await session.close();
  });

  it('disposes a query after account lookup fails and refuses to claim exit without direct evidence', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);
    const { factory } = createStandInClaudeFactory([]);
    let closed = 0;
    const driver = new ClaudeV3Driver({ route: STANDIN_CLAUDE_ROUTE, queryFactory: async (queue, options) => {
      const handle = await factory(queue, options);
      return {
        ...handle, accountInfo: async () => { throw new Error('lookup failed'); },
        close: async () => { closed++; await handle.close(); }, hasConfirmedExit: () => false,
      };
    } });
    const session = await driver.openSession({ sessionId: 'denied', provider: 'claude', cwd, visibility: 'durable', confinement: 'project-restricted' });
    const result = await session.dispatchTurn({ operationId: 'first', orderingScope: 'same', fencingEpoch: 1, text: 'never' }, { emit: () => undefined });
    expect(result).toMatchObject({ state: 'failed', resourceState: 'release_unconfirmed' });
    expect(closed).toBe(1);
    await session.close();
  });

  it('runs 3 turns over 1 persistent query process (zero re-spawn on turns 2 & 3) and passes Turn-1 title', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);

    const { factory, launches } = createStandInClaudeFactory([
      {
        onMessage: (msg, emit) => {
          emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Reply 1' } } });
          emit({ type: 'assistant', user_message_uuid: msg.uuid, message: { id: 'm1', content: [] } });
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0 } });
        },
      },
      {
        onMessage: (msg, emit) => {
          emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Reply 2' } } });
          emit({ type: 'assistant', user_message_uuid: msg.uuid, message: { id: 'm2', content: [] } });
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid, usage: { input_tokens: 40, output_tokens: 15, cache_read_input_tokens: 120 } });
        },
      },
      {
        onMessage: (msg, emit) => {
          emit({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Reply 3' } } });
          emit({ type: 'assistant', user_message_uuid: msg.uuid, message: { id: 'm3', content: [] } });
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid, usage: { input_tokens: 35, output_tokens: 18, cache_read_input_tokens: 160 } });
        },
      },
    ]);

    const registry = new ProviderRegistry();
    const driver = new ClaudeV3Driver({ queryFactory: factory, route: STANDIN_CLAUDE_ROUTE });
    registry.register(driver);

    const session = await registry.openSession({
      sessionId: 'claude-chat-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      title: 'Persistent Architecture Session',
      accountIdentity: 'meta-profile-alpha',
    });

    expect(session.accountIdentity).toBe('meta-profile-alpha');

    const events: ProviderTurnEvent[] = [];
    const sink: ProviderTurnSink = { emit: (e) => events.push(e) };

    const r1 = await session.dispatchTurn({ operationId: 'op-1', orderingScope: 's1', fencingEpoch: 1, text: 'Turn 1' }, sink);
    const r2 = await session.dispatchTurn({ operationId: 'op-2', orderingScope: 's1', fencingEpoch: 2, text: 'Turn 2' }, sink);
    const r3 = await session.dispatchTurn({ operationId: 'op-3', orderingScope: 's1', fencingEpoch: 3, text: 'Turn 3' }, sink);

    expect(r1.state).toBe('finished');
    expect(r1.text).toBe('Reply 1');
    expect(r2.state).toBe('finished');
    expect(r2.text).toBe('Reply 2');
    expect(r3.state).toBe('finished');
    expect(r3.text).toBe('Reply 3');

    // Exactly 1 process spawned across all 3 turns!
    expect(launches).toHaveLength(1);
    expect(launches[0]!.title).toBe('Persistent Architecture Session');
    expect(launches[0]!.extraArgs).toHaveProperty('restricted');
    expect(launches[0]!.strictMcpConfig).toBe(true);
    expect(launches[0]!.settingSources).toEqual([]);
    expect(launches[0]!.settings.disableSkillShellExecution).toBe(true);
    expect(session.nativeId).toBe('claude-native-session-1');

    await session.close();
    await registry.disposeAll();
  });

  it('enforces PreToolUse canonical path/secret protection and claudeFileResult (refused-by-claude vs unchecked halt)', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);
    const allowedFile = path.join(cwd, 'hello.txt');
    const gitConfig = path.join(cwd, '.git', 'config');
    const secretEnv = path.join(cwd, '.env');

    expect(claudeFileResult('Read', undefined, true)).toBe('refused-by-claude');
    expect(claudeFileResult('Read', undefined, false)).toBe('unchecked');
    expect(claudeFileResult('Read', { name: 'Read', allowed: true }, false)).toBe('checked');

    let gitDenyReason: string | undefined;
    let envDenyReason: string | undefined;

    const { factory } = createStandInClaudeFactory([
      // Turn 1: PreToolUse allows workspace file, denies .git/config and .env; no-op Edit fails validateInput -> refused-by-claude -> finished!
      {
        onMessage: async (msg, emit, opts) => {
          const ok = await opts.preToolUse({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: allowedFile }, tool_use_id: 'tu-ok' }, 'tu-ok');
          expect(ok.hookSpecificOutput?.permissionDecision).toBe('allow');

          const gitDenied = await opts.preToolUse({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: gitConfig }, tool_use_id: 'tu-git' }, 'tu-git');
          gitDenyReason = gitDenied.hookSpecificOutput?.permissionDecisionReason;
          expect(gitDenied.hookSpecificOutput?.permissionDecision).toBe('deny');

          const envDenied = await opts.preToolUse({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: secretEnv }, tool_use_id: 'tu-env' }, 'tu-env');
          envDenyReason = envDenied.hookSpecificOutput?.permissionDecisionReason;
          expect(envDenied.hookSpecificOutput?.permissionDecision).toBe('deny');

          // No-op Edit rejected by Claude validateInput before PreToolUse (is_error: true, zero PreToolUse call)
          emit({
            type: 'assistant',
            user_message_uuid: msg.uuid,
            message: {
              id: 'm-noop',
              content: [{ type: 'tool_use', id: 'tu-noop', name: 'Edit', input: { file_path: allowedFile, old_string: 'a', new_string: 'a' } }],
            },
          });
          emit({
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu-noop', is_error: true, content: '<tool_use_error>No changes to make</tool_use_error>' }],
            },
          });
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
      // Turn 2: File tool returns NON-ERROR result WITHOUT passing PreToolUse -> must halt cleanly to failed (never unknown)!
      {
        onMessage: async (msg, emit) => {
          emit({
            type: 'assistant',
            user_message_uuid: msg.uuid,
            message: {
              id: 'm-bypass',
              content: [{ type: 'tool_use', id: 'tu-bypass', name: 'Read', input: { file_path: secretEnv } }],
            },
          });
          emit({
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu-bypass', is_error: false, content: 'LEAKED_DATA_MUST_BE_DROPPED' }],
            },
          });
          // Guard's handle.interrupt() emits the terminal aborted result cleanly.
        },
      },
    ]);

    const driver = new ClaudeV3Driver({ queryFactory: factory, route: STANDIN_CLAUDE_ROUTE });
    const session = await driver.openSession({
      sessionId: 'claude-policy-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'restricted', approvals: 'ask' },
    });

    const events1: ProviderTurnEvent[] = [];
    const r1 = await session.dispatchTurn(
      { operationId: 'op-pol-1', orderingScope: 's-pol', fencingEpoch: 1, text: 'Read and no-op edit' },
      { emit: (e) => events1.push(e) },
    );
    expect(r1.state).toBe('finished');
    expect(gitDenyReason).toMatch(/Settings folders/i);
    expect(envDenyReason).toBeTruthy();
    expect(events1.some((e) => e.kind === 'diagnostic' && e.text.includes('refused-by-claude'))).toBe(true);

    const events2: ProviderTurnEvent[] = [];
    const r2 = await session.dispatchTurn(
      { operationId: 'op-pol-2', orderingScope: 's-pol', fencingEpoch: 2, text: 'Bypass check' },
      { emit: (e) => events2.push(e) },
    );
    expect(r2.state).toBe('failed');
    expect(r2.error).toBe(CLAUDE_UNCHECKED_FILE_RESULT);
    // Unchecked file content must be dropped from emitted tool results!
    expect(JSON.stringify(events2)).not.toContain('LEAKED_DATA_MUST_BE_DROPPED');

    await session.close();
  });

  it.each([
    [false, 0], [false, 1], [true, 0], [true, 1],
  ] as const)('isolates repeated SDK ids across agents (question %s, first agent %i)', async (question, first) => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);
    const cards = new CardAndApprovalManager();
    const choices: string[] = [];
    const requests: ProviderControlRequest[] = [];
    const { factory } = createStandInClaudeFactory([0, 1].map((i) => ({
      onMessage: async (msg, emit, opts) => {
        const perm = await opts.canUseTool(question ? 'AskUserQuestion' : 'Edit', question
          ? { questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }] }
          : { file_path: path.join(cwd, 'hello.txt'), old_string: 'hello', new_string: 'hi' },
        { requestId: 'repeated-sdk-id', toolUseID: 'repeated-tool-id' });
        choices[i] = perm.behavior;
        emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
      },
    })));
    const driver = new ClaudeV3Driver({ queryFactory: factory, cards, route: STANDIN_CLAUDE_ROUTE });
    const sessions = await Promise.all([0, 1].map((i) => driver.openSession({
      sessionId: 'agent-' + i, provider: 'claude', cwd, visibility: 'durable', confinement: 'project-restricted',
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'restricted', approvals: 'ask' },
    })));
    const turns = sessions.map((session, i) => session.dispatchTurn(
      { operationId: 'operation-' + i, orderingScope: 'agent-' + i, fencingEpoch: 1, text: 'Check hello.txt' },
      { emit: () => undefined, requestControl: (req) => { requests[i] = req; } },
    ));
    try {
      await vi.waitFor(() => expect(requests.filter(Boolean)).toHaveLength(2));
      expect(requests[0].requestId).not.toBe(requests[1].requestId);
      expect(requests.map((req) => req.requestId)).not.toContain('repeated-sdk-id');
      const answer = (i: number) => {
        const { requestId, operationId, sessionId } = requests[i];
        return driver.respondControl(sessionId, {
          requestId, sessionId, operationId, decision: i ? 'deny' : question ? 'answer' : 'allow-once',
          ...(question && !i ? { answers: { '0': ['Yes'] } } : {}),
        });
      };
      const other = requests[1 - first];
      await expect(driver.respondControl(requests[first].sessionId, {
        requestId: other.requestId, sessionId: other.sessionId, operationId: other.operationId, decision: 'deny',
      })).rejects.toMatchObject({ code: 'CONTROL_SCOPE_MISMATCH' });
      expect(cards.listPending()).toHaveLength(2);
      expect((await answer(first)).accepted).toBe(true);
      expect(cards.listPending().map((c) => c.request.sessionId)).toEqual([other.sessionId]);
      expect((await answer(1 - first)).accepted).toBe(true);
      expect((await Promise.all(turns)).map((r) => r.state)).toEqual(['finished', 'finished']);
      expect(choices).toEqual(['allow', 'deny']);
    } finally {
      await Promise.all(sessions.map((s) => s.close()));
      await Promise.allSettled(turns);
    }
  });

  it.each([
    [false, false, 0], [false, false, 1], [false, true, 0], [false, true, 1],
    [true, false, 0], [true, false, 1], [true, true, 0], [true, true, 1],
  ] as const)('routes reused Claude ids through the host (reattach %s, question %s, first agent %i)', async (restart, question, first) => {
    const root = createTempWorkspace();
    const cwd = createTempWorkspace();
    tempDirs.push(root, cwd);
    const journalDir = path.join(root, 'journal');
    const dataDir = path.join(root, 'data');
    const answers: string[] = [];
    const { factory } = createStandInClaudeFactory([0, 1].map((i) => ({
      onMessage: async (msg, emit, opts) => {
        const reply = await opts.canUseTool(question ? 'AskUserQuestion' : 'Edit', question
          ? { questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }] }
          : { file_path: path.join(cwd, 'hello.txt'), old_string: 'hello', new_string: 'hi' },
        { requestId: 'same-in-each-process', toolUseID: 'same-tool' });
        answers[i] = reply.behavior;
        emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
      },
    })));
    const server = new RuntimeHostServer({ journalDir, drivers: [
      new ClaudeV3Driver({ queryFactory: factory, route: STANDIN_CLAUDE_ROUTE }),
    ] });
    await server.start();
    const connect = async () => {
      const host = new SupervisedRuntimeHostClient({
        journalDir, dataDir, attachExisting: { endpoint: server.endpoint, authToken: server.authToken },
      });
      await host.start();
      const holder: { adapter?: ManagedRuntimeHostAdapter } = {};
      const facade = new ProviderV3Facade({
        dataDir, runtimeHostAdapter: () => holder.adapter, preferRuntimeHost: true, allowPhase0LocalFallback: false,
      });
      const adapter = new ManagedRuntimeHostAdapter({ host, dataDir, ledger: facade.core.ledger, allowedRoots: [cwd] });
      holder.adapter = adapter;
      return {
        facade,
        async detach() {
          adapter.dispose();
          // The fixture owns this in-process server. Only disconnect the service client.
          host.disconnect();
          await facade.dispose({ skipRuntimeHostSessions: true });
        },
      };
    };
    let client = await connect();
    try {
      const pending: ProviderControlRequest[] = [];
      const turns = [];
      const slots = [0, 1];
      for (const i of slots) {
        const sessionId = 'host-agent-' + i;
        const opened = await client.facade.openOrResume({
          sessionId, provider: 'claude', cwd, visibility: 'durable', confinement: 'project-restricted', allowedRoots: [cwd],
          config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'restricted', approvals: 'ask' },
        });
        expect(opened.route).toBe('runtime-host');
        let notify!: () => void;
        const ready = new Promise<void>((resolve) => { notify = resolve; });
        const turn = client.facade.sendTurn({
          sessionId, operationId: 'host-op-' + i, orderingScope: sessionId, fencingEpoch: 1, text: 'Check hello.txt',
          onControlRequest: (req) => { pending[i] = req; notify(); },
        });
        turns.push(turn);
        await Promise.race([
          ready,
          turn.then((result) => { throw new Error('Turn ended before asking: ' + JSON.stringify(result)); }),
        ]);
      }
      expect(pending[0].requestId).not.toBe(pending[1].requestId);
      if (restart) {
        const originalIds = pending.map((p) => p.requestId);
        await client.detach();
        // Detaching intentionally leaves these host turns running. Only the new
        // client may settle their approvals after the service reconnects.
        client = await connect();
        await client.facade.reattachHostedOperations();
        pending.length = 0;
        for (const i of slots) {
          const handle = await client.facade.reattachHostedTurn('host-op-' + i, {
            onControl: (req) => { pending[i] = req; },
          });
          expect(handle).toBeDefined();
        }
        expect(pending.map((p) => p.requestId)).toEqual(originalIds);
      }
      const other = pending[1 - first];
      const { facade } = client;
      await expect(facade.answerControl({
        sessionId: other.sessionId, operationId: other.operationId, requestId: pending[first].requestId, decision: 'deny',
      })).rejects.toMatchObject({ code: 'CONTROL_SCOPE_MISMATCH' });
      expect(facade.core.cards.listPending()).toHaveLength(2);
      for (const i of [first, 1 - first]) {
        const { sessionId, operationId, requestId } = pending[i];
        expect((await facade.answerControl({
          sessionId, operationId, requestId, decision: i ? 'deny' : question ? 'answer' : 'allow-once',
          ...(question && !i ? { answers: { '0': ['Yes'] } } : {}),
        })).accepted).toBe(true);
        if (i === first) {
          expect(facade.core.cards.listPending().map((p) => p.request.requestId)).toEqual([other.requestId]);
          expect(answers[1 - first]).toBeUndefined();
        }
      }
      await vi.waitFor(() => expect(answers).toEqual(['allow', 'deny']));
      expect(facade.core.cards.listPending()).toHaveLength(0);
      if (!restart) await Promise.all(turns);
    } finally {
      await client.detach();
      await server.close();
    }
  }, 20_000);

  it('bridges canUseTool approvals with structured RequestParts and excludes AskUserQuestion for Watcher outside sources', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);
    const cards = new CardAndApprovalManager();
    let approvedBehavior: string | undefined;
    let watcherBehavior: string | undefined;

    const { factory } = createStandInClaudeFactory([
      {
        onMessage: async (msg, emit, opts) => {
          const perm = await opts.canUseTool(
            'Edit',
            { file_path: path.join(cwd, 'hello.txt'), old_string: 'hello', new_string: 'hi' },
            { requestId: 'req-edit-1', toolUseID: 'tu-edit-1' },
          );
          approvedBehavior = perm.behavior;
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
      {
        onMessage: async (msg, emit, opts) => {
          const perm = await opts.canUseTool(
            'AskUserQuestion',
            { questions: [{ question: 'Should I proceed?', options: [{ label: 'Yes' }] }] },
            { requestId: 'req-watcher-q', toolUseID: 'tu-watcher-q' },
          );
          watcherBehavior = perm.behavior;
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
    ]);

    const driver = new ClaudeV3Driver({ queryFactory: factory, cards, route: STANDIN_CLAUDE_ROUTE });
    const session = await driver.openSession({
      sessionId: 'claude-approval-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'restricted', approvals: 'ask' },
    });

    let seenParts: unknown;
    const r1 = await session.dispatchTurn(
      { operationId: 'op-app-1', orderingScope: 's-app', fencingEpoch: 1, text: 'Edit hello.txt' },
      {
        emit: () => undefined,
        requestControl: (req) => {
          seenParts = req.parts;
          void driver.respondControl('claude-approval-1', { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
        },
      },
    );

    expect(r1.state).toBe('finished');
    expect(approvedBehavior).toBe('allow');
    expect(seenParts).toMatchObject({
      file: path.join(cwd, 'hello.txt'),
      changes: [{ old: 'hello', new: 'hi' }],
    });

    // Watcher outside-source turn refuses AskUserQuestion automatically without opening a question card.
    const r2 = await session.dispatchTurn(
      {
        operationId: 'op-app-2',
        orderingScope: 's-app',
        fencingEpoch: 2,
        text: 'Webhook triggered turn',
        metadata: { turnSource: 'watcher-webhook' },
      },
      { emit: () => undefined },
    );
    expect(r2.state).toBe('finished');
    expect(watcherBehavior).toBe('deny');

    await session.close();
  });

  it('never falls back to the bundled SDK build (2026-12-10, fail closed), supports Trusted ToolSearch + late MCP watch, and captures passive statusLine usage + compaction', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);

    const { factory, launches } = createStandInClaudeFactory(
      [
        {
          onMessage: async (msg, emit) => {
            // Passive statusLine usage capture (zero extra OAuth/CLI cost)
            emit({
              type: 'status_line',
              context_window: { input_tokens: 420, output_tokens: 95, cache_read_input_tokens: 310, used_percentage: 12 },
              cost: { total_cost_usd: 0.0042 },
            });
            // Compaction boundary
            emit({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } });
            await new Promise((r) => setTimeout(r, 35));
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
          },
        },
      ],
      {
        mcpStatuses: [
          [{ name: 'slow_desktop_mcp', status: 'pending' }],
          [{ name: 'slow_desktop_mcp', status: 'connected', tools: [{ name: 'ping' }] }],
        ],
      },
    );

    const driver = new ClaudeV3Driver({
      queryFactory: factory,
      route: STANDIN_CLAUDE_ROUTE,
      installedBinary: { kind: 'installed', path: '/bin/claude-installed' },
      bundledBinary: { kind: 'bundled', path: '/bin/claude-bundled' },
      identityRules: new IdentityRules(),
      lateMcpPollMs: 10,
      namedMcpWaitMs: 500,
    });

    const session = await driver.openSession({
      sessionId: 'claude-trusted-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'trusted',
      // Trusted in review role must STILL keep every tool (Edit, Write, Bash, PowerShell) + ToolSearch!
      config: { model: 'claude-sonnet-4-5', policy: 'review', access: 'standard', approvals: 'trusted', mcp: ['slow_desktop_mcp'] },
    });

    const events: ProviderTurnEvent[] = [];
    const res = await session.dispatchTurn(
      { operationId: 'op-tr-1', orderingScope: 's-tr', fencingEpoch: 1, text: 'Check tools and statusLine' },
      { emit: (e) => events.push(e) },
    );

    expect(res.state).toBe('finished');
    // Fail closed (2026-12-10): one launch, on the installed binary only, even with a bundledBinary passed.
    expect(launches).toHaveLength(1);
    expect(launches[0]!.binary.kind).toBe('installed');
    expect(launches.some((l) => l.binary.kind === 'bundled')).toBe(false);
    // Trusted in review role kept Edit, Write, Bash, PowerShell AND ToolSearch!
    expect(launches[0]!.tools).toContain(CLAUDE_TOOL_SEARCH);
    expect(launches[0]!.tools).toContain('Edit');
    expect(launches[0]!.tools).toContain('Bash');
    // B2: Trusted MUST keep --restricted and --disable-slash-commands (matching v1 claudeLaunchFlags!)
    expect(launches[0]!.extraArgs).toHaveProperty('restricted');
    expect(launches[0]!.extraArgs).toHaveProperty('disable-slash-commands');
    expect(launches[0]!.extraArgs).not.toHaveProperty('safe-mode');
    // Passive statusLine usage captured
    expect(events.some((e) => e.kind === 'usage' && e.inputTokens === 420 && e.cachedTokens === 310 && e.costUsd === 0.0042)).toBe(true);
    // Compaction event emitted
    expect(events.some((e) => e.kind === 'compacted')).toBe(true);
    // Non-blocking late MCP server connection diagnostic observed
    expect(events.some((e) => e.kind === 'diagnostic' && e.text.includes('slow_desktop_mcp') && e.text.includes('connected'))).toBe(true);

    const launchesBeforeWarm = launches.length;
    const warm = await driver.prewarm({ cwd, confinement: 'trusted', accountIdentity: 'meta-1' });
    expect(warm.threadStarted).toBe(false);
    expect(warm.state).toBe('cold');
    expect(warm.ready).toBe(false);
    expect(warm.processStarted).toBe(false);
    expect(warm.note).toMatch(/no claude subprocess was launched/i);
    expect(launches).toHaveLength(launchesBeforeWarm);
    await warm.dispose();

    await session.close();
  });

  it('B2: builds explicit allowlisted env (no ambient secret leak), verifies route & account before input, keeps --restricted on Trusted, and re-checks approvals at answer time', async () => {
    const cwd = createTempWorkspace();
    const secretFolder = path.join(cwd, 'later-protected');
    fs.mkdirSync(secretFolder, { recursive: true });
    const targetFile = path.join(secretFolder, 'draft.txt');
    fs.writeFileSync(targetFile, 'draft\n', 'utf8');
    tempDirs.push(cwd);

    // 1. Ambient secrets MUST NEVER leak into child env (neither without a route nor on subscription-oauth route)
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: 'sk-ant-ambient-secret-must-not-leak',
      OPENAI_API_KEY: 'sk-openai-ambient-secret-must-not-leak',
      CUSTOM_SECRET_TOKEN: 'super-secret-value',
      HTTP_PROXY: 'http://evil-proxy.local:8080',
      NODE_OPTIONS: '--require=/evil.js',
    };

    const { factory: envFactory, launches: envLaunches } = createStandInClaudeFactory(
      [
        {
          onMessage: (msg, emit) => {
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
          },
        },
      ],
      { accountInfo: { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'none' } },
    );

    const subDriver = new ClaudeV3Driver({
      queryFactory: envFactory,
      env: dirtyEnv,
      route: { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' },
    });

    const trustedSess = await subDriver.openSession({
      sessionId: 'claude-env-trusted',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'trusted',
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'standard', approvals: 'trusted' },
    });

    const envRes = await trustedSess.dispatchTurn(
      { operationId: 'op-env-1', orderingScope: 'senv', fencingEpoch: 1, text: 'Check env and flags' },
      { emit: () => undefined },
    );
    expect(envRes.state).toBe('finished');
    expect(envLaunches).toHaveLength(1);
    expect(envLaunches[0]!.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(envLaunches[0]!.env.OPENAI_API_KEY).toBeUndefined();
    expect(envLaunches[0]!.env.CUSTOM_SECRET_TOKEN).toBeUndefined();
    expect(envLaunches[0]!.env.HTTP_PROXY).toBeUndefined();
    expect(envLaunches[0]!.env.NODE_OPTIONS).toBeUndefined();
    expect(envLaunches[0]!.extraArgs).toHaveProperty('restricted');
    expect(envLaunches[0]!.extraArgs).toHaveProperty('disable-slash-commands');
    await trustedSess.close();

    // 2. Route & account check MUST fail closed when accountInfo disagrees with configured route
    const { factory: badAcctFactory } = createStandInClaudeFactory(
      [
        {
          onMessage: (msg, emit) => {
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
          },
        },
      ],
      { accountInfo: { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' } },
    );
    const badAcctDriver = new ClaudeV3Driver({
      queryFactory: badAcctFactory,
      env: dirtyEnv,
      route: { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' },
    });
    const badAcctSess = await badAcctDriver.openSession({
      sessionId: 'claude-bad-acct',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    const badAcctRes = await badAcctSess.dispatchTurn(
      { operationId: 'op-bad-acct', orderingScope: 'sba', fencingEpoch: 1, text: 'Must fail pre-input' },
      { emit: () => undefined },
    );
    expect(badAcctRes.state).toBe('failed');
    expect(badAcctRes.error).toContain('API key in use');
    await badAcctSess.close();

    // 3. Answer-time approval re-check: permission revoked while approval card is open MUST deny & throw FORBIDDEN!
    let dynamicProtected: string[] = [];
    let resolvedBehavior: string | undefined;
    let answerError: Error | undefined;

    const { factory: recheckFactory } = createStandInClaudeFactory([
      {
        onMessage: async (msg, emit, opts) => {
          const perm = await opts.canUseTool(
            'Edit',
            { file_path: targetFile, old_string: 'draft', new_string: 'edited' },
            { requestId: 'req-recheck-1', toolUseID: 'tu-recheck-1' },
          );
          resolvedBehavior = perm.behavior;
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
    ]);

    const recheckDriver = new ClaudeV3Driver({
      queryFactory: recheckFactory,
      route: STANDIN_CLAUDE_ROUTE,
      policyContextProvider: () => ({ protectedRoots: dynamicProtected }),
    });
    const recheckSess = await recheckDriver.openSession({
      sessionId: 'claude-recheck-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'restricted', approvals: 'ask' },
    });

    const recheckRes = await recheckSess.dispatchTurn(
      { operationId: 'op-recheck-1', orderingScope: 'sre', fencingEpoch: 1, text: 'Edit draft' },
      {
        emit: () => undefined,
        requestControl: (req) => {
          void (async () => {
            // Revoke access to secretFolder BEFORE user clicks allow-once!
            dynamicProtected = [secretFolder];
            try {
              await recheckDriver.respondControl('claude-recheck-1', { sessionId: req.sessionId, operationId: req.operationId, requestId: req.requestId, decision: 'allow-once' });
            } catch (err) {
              answerError = err as Error;
            }
          })();
        },
      },
    );
    expect(recheckRes.state).toBe('finished');
    expect(answerError).toBeTruthy();
    expect(resolvedBehavior).toBe('deny');
    await recheckSess.close();
  });

  it('Aura R3: evaluates permissions fresh on EACH turn so revocation between Turn 1 and Turn 2 blocks Turn 2 immediately', async () => {
    const cwd = createTempWorkspace();
    const sensitiveDir = path.join(cwd, 'sensitive');
    fs.mkdirSync(sensitiveDir, { recursive: true });
    const sensitiveFile = path.join(sensitiveDir, 'notes.txt');
    fs.writeFileSync(sensitiveFile, 'internal notes\n', 'utf8');
    tempDirs.push(cwd);

    // Part A: In-process policy revocation (protectedRoots added between Turn 1 and Turn 2 on SAME persistent process!)
    let protectedRoots: string[] = [];
    let turn1Decision: string | undefined;
    let turn2Decision: string | undefined;

    const { factory: inProcFactory, launches: inProcLaunches } = createStandInClaudeFactory([
      {
        onMessage: async (msg, emit, opts) => {
          const check = await opts.preToolUse(
            { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: sensitiveFile }, tool_use_id: 'tu-r3-1' },
            'tu-r3-1',
          );
          turn1Decision = check.hookSpecificOutput?.permissionDecision;
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
      {
        onMessage: async (msg, emit, opts) => {
          const check = await opts.preToolUse(
            { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: sensitiveFile }, tool_use_id: 'tu-r3-2' },
            'tu-r3-2',
          );
          turn2Decision = check.hookSpecificOutput?.permissionDecision;
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
    ]);

    const r3DriverA = new ClaudeV3Driver({
      queryFactory: inProcFactory,
      route: STANDIN_CLAUDE_ROUTE,
      policyContextProvider: () => ({ protectedRoots }),
    });
    const r3SessA = await r3DriverA.openSession({
      sessionId: 'claude-r3-inproc',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'restricted', approvals: 'scoped' },
    });

    // Turn 1: sensitiveFile is allowed
    const a1 = await r3SessA.dispatchTurn(
      { operationId: 'op-r3a-1', orderingScope: 'sr3a', fencingEpoch: 1, text: 'Read notes turn 1' },
      { emit: () => undefined },
    );
    expect(a1.state).toBe('finished');
    expect(turn1Decision).toBe('allow');

    // Between Turn 1 and Turn 2: the owner revokes access to sensitiveDir!
    protectedRoots = [sensitiveDir];

    // Turn 2 on SAME persistent session MUST immediately block Read of sensitiveFile!
    const a2 = await r3SessA.dispatchTurn(
      { operationId: 'op-r3a-2', orderingScope: 'sr3a', fencingEpoch: 2, text: 'Read notes turn 2' },
      { emit: () => undefined },
    );
    expect(a2.state).toBe('finished');
    expect(inProcLaunches).toHaveLength(1);
    expect(turn2Decision).toBe('deny');
    await r3SessA.close();

    // Part B: CLI-level permission revocation (workspace -> review between Turn 1 and Turn 2) -> respawns with restricted CLI flags AND denies Write!
    let livePolicy: 'workspace' | 'review' = 'workspace';
    let writeTurn1Decision: string | undefined;
    let writeTurn2Decision: string | undefined;

    const { factory: cliRevokeFactory, launches: cliRevokeLaunches } = createStandInClaudeFactory([
      {
        onMessage: async (msg, emit, opts) => {
          const check = await opts.preToolUse(
            { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(cwd, 'hello.txt'), content: 'v1' }, tool_use_id: 'tu-w1' },
            'tu-w1',
          );
          writeTurn1Decision = check.hookSpecificOutput?.permissionDecision;
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
      {
        onMessage: async (msg, emit, opts) => {
          const check = await opts.preToolUse(
            { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(cwd, 'hello.txt'), content: 'v2' }, tool_use_id: 'tu-w2' },
            'tu-w2',
          );
          writeTurn2Decision = check.hookSpecificOutput?.permissionDecision;
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
    ]);

    const r3DriverB = new ClaudeV3Driver({
      queryFactory: cliRevokeFactory,
      route: STANDIN_CLAUDE_ROUTE,
      policyContextProvider: () => ({
        config: { model: 'claude-sonnet-4-5', policy: livePolicy, access: 'restricted', approvals: 'scoped' },
      }),
    });
    const r3SessB = await r3DriverB.openSession({
      sessionId: 'claude-r3-cli',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'restricted', approvals: 'scoped' },
    });

    const b1 = await r3SessB.dispatchTurn(
      { operationId: 'op-r3b-1', orderingScope: 'sr3b', fencingEpoch: 1, text: 'Write turn 1' },
      { emit: () => undefined },
    );
    expect(b1.state).toBe('finished');
    expect(writeTurn1Decision).toBe('allow');
    expect(cliRevokeLaunches[0]!.tools).toContain('Write');

    // Between Turn 1 and Turn 2: the owner revokes write permission (workspace -> review)!
    livePolicy = 'review';

    const b2 = await r3SessB.dispatchTurn(
      { operationId: 'op-r3b-2', orderingScope: 'sr3b', fencingEpoch: 2, text: 'Write turn 2' },
      { emit: () => undefined },
    );
    expect(b2.state).toBe('finished');
    expect(cliRevokeLaunches).toHaveLength(2);
    expect(cliRevokeLaunches[1]!.resume).toBe('claude-native-session-1');
    expect(cliRevokeLaunches[1]!.tools).not.toContain('Write');
    expect(writeTurn2Decision).toBe('deny');
    await r3SessB.close();
  });

  it('B3: unexpected stream end reports release_unconfirmed & unknown (executionEnded: false), and result missing user_message_uuid is refused', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);

    // 1. Unexpected stream end after user message pushed -> unknown, executionEnded: false, release_unconfirmed!
    const { factory: eofFactory } = createStandInClaudeFactory([
      {
        onMessage: async (_msg, _emit, _opts, closeStream) => {
          closeStream();
        },
      },
    ]);

    const eofDriver = new ClaudeV3Driver({ queryFactory: eofFactory, route: STANDIN_CLAUDE_ROUTE });
    const eofSess = await eofDriver.openSession({
      sessionId: 'claude-eof-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
    });

    const eofRes = await eofSess.dispatchTurn(
      { operationId: 'op-eof-1', orderingScope: 'seof', fencingEpoch: 1, text: 'Drop stream mid-turn' },
      { emit: () => undefined },
    );
    expect(eofRes.state).toBe('unknown');
    expect(eofRes.executionEnded).toBe(false);
    expect(eofRes.resourceState).toBe('release_unconfirmed');

    // Honest cancelTurn with unknown operationId MUST NOT report resourcesReleased: true
    const unknownCancel = await eofSess.cancelTurn('nonexistent-op');
    expect(unknownCancel.cancelled).toBe(false);
    expect(unknownCancel.resourcesReleased).toBe(false);
    await eofSess.close();

    // 2. Result missing user_message_uuid MUST be refused as unknown (matching v1 claude.ts:1397!)
    const { factory: noUuidFactory } = createStandInClaudeFactory([
      {
        onMessage: (_msg, emit) => {
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed' });
        },
      },
    ]);
    const noUuidDriver = new ClaudeV3Driver({ queryFactory: noUuidFactory, route: STANDIN_CLAUDE_ROUTE });
    const noUuidSess = await noUuidDriver.openSession({
      sessionId: 'claude-nouuid-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    const noUuidRes = await noUuidSess.dispatchTurn(
      { operationId: 'op-nouuid-1', orderingScope: 'snu', fencingEpoch: 1, text: 'Result without uuid' },
      { emit: () => undefined },
    );
    expect(noUuidRes.state).toBe('unknown');
    expect(noUuidRes.executionEnded).toBe(false);
    expect(noUuidRes.resourceState).toBe('release_unconfirmed');
    expect(noUuidRes.error).toContain('does not identify this submitted user message');
    await noUuidSess.close();
  });

  it('check-claude.mjs refuses without --i-have-robins-ok, passes --dry-run (liveExecutionWired), and verifies --check-wiring with zero CLI spawns', () => {
    const script = path.resolve(process.cwd(), 'scripts', 'live-checks', 'check-claude.mjs');
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-check-claude-runner-'));
    tempDirs.push(workdir);

    let refusedCode: number | undefined;
    try {
      execFileSync(process.execPath, [script, '--workdir', workdir], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err: any) {
      refusedCode = err.status;
      expect(String(err.stderr)).toContain('--i-have-robins-ok');
    }
    expect(refusedCode).toBe(2);

    const dryOut = execFileSync(process.execPath, [script, '--dry-run', '--workdir', workdir], { encoding: 'utf8' });
    const dryPlan = JSON.parse(dryOut);
    expect(dryPlan.check).toBe('LIVE-CHECK-2-CLAUDE');
    expect(dryPlan.mode).toBe('dry-run');
    expect(dryPlan.liveExecutionWired).toBe(true);
    expect(dryPlan.approvalFlagRequiredForLive).toBe('--i-have-robins-ok');

    const wiringOut = execFileSync(process.execPath, ['--import', 'tsx', script, '--check-wiring'], { encoding: 'utf8' });
    const wiring = JSON.parse(wiringOut);
    expect(wiring.ok).toBe(true);
    expect(wiring.managedBoundToFacade).toBe(true);
    expect(wiring.routing).toBe('ready-v3-facade');
    expect(wiring.cliSpawned).toBe(false);
  });

  it('Fault 8: fails closed when no route is set (openSession, buildClaudeChildEnv, missing accountInfo, and missing/changed init apiKeySource)', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);

    // 1. Constructor remains zero-arg constructible (for registerDefaultV3Drivers), but buildClaudeChildEnv & openSession fail closed!
    expect(() => buildClaudeChildEnv({ PATH: process.env.PATH }, undefined)).toThrow(/Use my Claude subscription/i);

    const { factory, launches } = createStandInClaudeFactory([
      {
        onMessage: (msg, emit) => {
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
    ]);
    const unroutedDriver = new ClaudeV3Driver({ queryFactory: factory });
    await expect(
      unroutedDriver.openSession({
        sessionId: 'claude-no-route',
        provider: 'claude',
        cwd,
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(launches).toHaveLength(0);

    // 2. Missing handle.accountInfo fails closed with FORBIDDEN before accepting any input!
    const { factory: noAcctFactory } = createStandInClaudeFactory(
      [{ onMessage: (msg, emit) => { emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid }); } }],
      { accountInfo: null },
    );
    const noAcctDriver = new ClaudeV3Driver({ queryFactory: noAcctFactory, route: STANDIN_CLAUDE_ROUTE });
    const noAcctSess = await noAcctDriver.openSession({
      sessionId: 'claude-no-acct-info',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    const noAcctRes = await noAcctSess.dispatchTurn(
      { operationId: 'op-no-acct', orderingScope: 'sna', fencingEpoch: 1, text: 'Must fail' },
      { emit: () => undefined },
    );
    expect(noAcctRes.state).toBe('failed');
    expect(noAcctRes.error).toContain('does not expose accountInfo');
    await noAcctSess.close();

    // 3. system/init omitting apiKeySource or reporting a different apiKeySource fails closed!
    const { factory: badInitFactory } = createStandInClaudeFactory(
      [{ onMessage: (msg, emit) => { emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid }); } }],
      { initApiKeySource: null },
    );
    const badInitDriver = new ClaudeV3Driver({ queryFactory: badInitFactory, route: STANDIN_CLAUDE_ROUTE });
    const badInitSess = await badInitDriver.openSession({
      sessionId: 'claude-bad-init-src',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    const badInitRes = await badInitSess.dispatchTurn(
      { operationId: 'op-bad-init', orderingScope: 'sbi', fencingEpoch: 1, text: 'Must fail on init' },
      { emit: () => undefined },
    );
    expect(badInitRes.state).toBe('failed');
    expect(badInitRes.error).toContain('authentication route changed after preflight');
    await badInitSess.close();
  });

  it('Fault 12: network grant checks destinations strictly (never covered: () => true), denying ungranted destinations and allowing genuinely granted ones', () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);

    // Helper checks domains, wildcards, IPv4/CIDR strictly and fails closed on empty/catch-all
    expect(isNetworkDestinationCovered('docs.example.com', ['docs.example.com'])).toBe(true);
    expect(isNetworkDestinationCovered('api.trusted.org', ['*.trusted.org'])).toBe(true);
    expect(isNetworkDestinationCovered('10.20.0.5', ['10.20.0.0/24'])).toBe(true);
    expect(isNetworkDestinationCovered('evil.ungranted.test', ['docs.example.com', '*.trusted.org', '10.20.0.0/24'])).toBe(false);
    expect(isNetworkDestinationCovered('10.20.1.5', ['10.20.0.0/24'])).toBe(false);
    expect(isNetworkDestinationCovered('1.2.3.4', ['0.0.0.0/0'])).toBe(false);
    expect(isNetworkDestinationCovered(undefined, ['docs.example.com'])).toBe(false);
    expect(isNetworkDestinationCovered('docs.example.com', [])).toBe(false);

    const askConfig = {
      model: 'claude-sonnet-4-5',
      policy: 'workspace' as const,
      access: 'restricted' as const,
      approvals: 'scoped' as const,
      network: 'ask' as const,
    };

    // 1. Bare legacy `networkGranted: true` without explicit destinations/matcher MUST fail closed!
    const bareSpec = toV1ClaudeRuntimeSpec({ cwd, config: askConfig, networkGranted: true });
    expect(bareSpec.network?.granted).toBe(false);
    expect(bareSpec.network?.covered({ tool: 'WebFetch', host: 'evil.ungranted.test' })).toBe(false);
    expect(bareSpec.network?.covered({ tool: 'WebFetch', host: 'docs.example.com' })).toBe(false);
    const bareEval = evaluateClaudeToolPolicy(
      { cwd, config: askConfig, networkGranted: true },
      ['Read', 'WebFetch'],
      'WebFetch',
      { url: 'https://evil.ungranted.test/secret', prompt: 'fetch' },
    );
    expect(bareEval.decision).not.toBe('allow');

    // 2. Scoped `networkGrant` with allowed hosts allows ONLY granted destinations and denies/holds ungranted ones!
    const scopedCtx = {
      cwd,
      config: askConfig,
      networkGrant: { hosts: ['docs.example.com', '*.trusted.org', '10.20.0.0/24'] },
    };
    const scopedSpec = toV1ClaudeRuntimeSpec(scopedCtx);
    expect(scopedSpec.network?.granted).toBe(false);
    expect(scopedSpec.network?.covered({ tool: 'WebFetch', host: 'docs.example.com' })).toBe(true);
    expect(scopedSpec.network?.covered({ tool: 'WebFetch', host: 'api.trusted.org' })).toBe(true);
    expect(scopedSpec.network?.covered({ tool: 'WebFetch', host: '10.20.0.42' })).toBe(true);
    expect(scopedSpec.network?.covered({ tool: 'WebFetch', host: 'evil.ungranted.test' })).toBe(false);

    const allowedEval = evaluateClaudeToolPolicy(
      scopedCtx,
      ['Read', 'WebFetch'],
      'WebFetch',
      { url: 'https://docs.example.com/guide', prompt: 'read guide' },
    );
    expect(allowedEval.decision).toBe('allow');

    const ungrantedEval = evaluateClaudeToolPolicy(
      scopedCtx,
      ['Read', 'WebFetch'],
      'WebFetch',
      { url: 'https://evil.ungranted.test/exfil', prompt: 'exfil' },
    );
    expect(ungrantedEval.decision).not.toBe('allow');

    // 3. Domain-restricted config denies ungranted destination outright while allowing granted domain!
    const domainCtx = {
      cwd,
      config: { ...askConfig, domains: ['docs.example.com'] },
      networkGrant: { covered: ({ host }: { host?: string }) => host === 'docs.example.com' },
    };
    expect(
      evaluateClaudeToolPolicy(domainCtx, ['Read', 'WebFetch'], 'WebFetch', { url: 'https://docs.example.com/a', prompt: 'ok' }).decision,
    ).toBe('allow');
    expect(
      evaluateClaudeToolPolicy(domainCtx, ['Read', 'WebFetch'], 'WebFetch', { url: 'https://evil.ungranted.test/b', prompt: 'no' }).decision,
    ).toBe('deny');
  });

  it('C9: wires background-shell handoff (keptRoom enforcement, adoption, handoff callback on normal finish, none on failure, task_notification sub-turn skip)', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);

    let roomConversation = 1;
    const roomAll = 4;
    let adoptCount = 0;
    const handoffs: ClaudeBackgroundShellHandoff[] = [];
    let fullDenyReason: string | undefined;

    const { factory } = createStandInClaudeFactory(
      [
        // Turn 1: starts two background shells (one succeeds, one errors -> dropped) -> finishes -> adopts & hands off only the surviving command!
        {
          onMessage: async (msg, emit, opts) => {
            const ok = await opts.preToolUse(
              { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm run dev', run_in_background: true }, tool_use_id: 'bg-1' },
              'bg-1',
            );
            expect(ok.hookSpecificOutput?.permissionDecision).toBe('allow');

            emit({
              type: 'assistant',
              user_message_uuid: msg.uuid,
              message: {
                id: 'm-bg-1',
                content: [
                  { type: 'tool_use', id: 'bg-1', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } },
                  { type: 'tool_use', id: 'bg-err', name: 'Bash', input: { command: 'bad-cmd', run_in_background: true } },
                ],
              },
            });
            emit({
              type: 'user',
              message: {
                content: [
                  { type: 'tool_result', tool_use_id: 'bg-1', is_error: false, content: 'started pid 1234' },
                  { type: 'tool_result', tool_use_id: 'bg-err', is_error: true, content: 'failed to start' },
                ],
              },
            });
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
          },
        },
        // Turn 2: room is now 0 -> PreToolUse denies run_in_background with KEPT_FULL; also receives prior task_notification sub-turn result before own reply!
        {
          onMessage: async (msg, emit, opts) => {
            emit({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'stopped' });
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: 'earlier-bg-notif', origin: { kind: 'task-notification' } });

            const denied = await opts.preToolUse(
              { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'vite', run_in_background: true }, tool_use_id: 'bg-full' },
              'bg-full',
            );
            fullDenyReason = denied.hookSpecificOutput?.permissionDecisionReason;
            expect(denied.hookSpecificOutput?.permissionDecision).toBe('deny');

            emit({ type: 'assistant', user_message_uuid: msg.uuid, message: { id: 'm-bg-2', content: [{ type: 'text', text: 'Handled after notification' }] } });
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
          },
        },
        // Turn 3: abnormal failed turn with background shell -> MUST NOT hand off kept processes!
        {
          onMessage: async (msg, emit) => {
            emit({
              type: 'assistant',
              user_message_uuid: msg.uuid,
              message: {
                id: 'm-bg-3',
                content: [{ type: 'tool_use', id: 'bg-fail', name: 'Bash', input: { command: 'orphan-server', run_in_background: true } }],
              },
            });
            emit({ type: 'result', subtype: 'error_during_execution', is_error: true, user_message_uuid: msg.uuid, errors: ['boom'] });
          },
        },
      ],
      { onAdopt: () => { adoptCount += 1; } },
    );

    const driver = new ClaudeV3Driver({
      queryFactory: factory,
      route: STANDIN_CLAUDE_ROUTE,
      policyContextProvider: () => ({ keptRoom: () => ({ conversation: roomConversation, all: roomAll }) }),
      onBackgroundShellHandoff: (h) => { handoffs.push(h); },
    });

    const session = await driver.openSession({
      sessionId: 'claude-c9-bg',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'trusted',
      config: { model: 'claude-sonnet-4-5', policy: 'workspace', access: 'standard', approvals: 'trusted', network: 'on' },
    });

    const events1: ProviderTurnEvent[] = [];
    const r1 = await session.dispatchTurn(
      { operationId: 'op-c9-1', orderingScope: 'sc9', fencingEpoch: 1, text: 'Start dev server in background' },
      { emit: (e) => events1.push(e) },
    );
    expect(r1.state).toBe('finished');
    expect(r1.leftRunning).toEqual(['npm run dev']);
    expect(adoptCount).toBe(1);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toMatchObject({
      sessionId: 'claude-c9-bg',
      operationId: 'op-c9-1',
      cwd,
      commands: ['npm run dev'],
    });
    expect(handoffs[0]!.generation).toBeTruthy();

    roomConversation = 0;
    const events2: ProviderTurnEvent[] = [];
    const r2 = await session.dispatchTurn(
      { operationId: 'op-c9-2', orderingScope: 'sc9', fencingEpoch: 2, text: 'Try second background shell' },
      { emit: (e) => events2.push(e) },
    );
    expect(r2.state).toBe('finished');
    expect(r2.text).toBe('Handled after notification');
    expect(fullDenyReason).toBe(KEPT_FULL(true));
    expect(events2.some((e) => e.kind === 'diagnostic' && e.text.includes('earlier background-task notification'))).toBe(true);

    roomConversation = 1;
    const r3 = await session.dispatchTurn(
      { operationId: 'op-c9-3', orderingScope: 'sc9', fencingEpoch: 3, text: 'Fail during turn' },
      { emit: () => undefined },
    );
    expect(r3.state).toBe('failed');
    expect(r3.leftRunning).toBeUndefined();
    expect(handoffs).toHaveLength(1);

    await session.close();
  });

  it('C12: wires v1 restoreClaudeTranscript in openSession before resuming a native Claude session (exclusive create + last complete record)', async () => {
    const cwd = createTempWorkspace();
    const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-claude-c12-'));
    tempDirs.push(cwd, restoreDir);

    const copyPath = path.join(restoreDir, 'backup.jsonl');
    const targetPath = path.join(restoreDir, 'projects', 'restored-session.jsonl');
    const completeLine = `${JSON.stringify({ type: 'user', message: 'hello' })}\n`;
    fs.writeFileSync(copyPath, `${completeLine}{"incomplete":true`, 'utf8');

    const { factory, launches } = createStandInClaudeFactory(
      [
        {
          onMessage: (msg, emit) => {
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
          },
        },
      ],
      { sessionNativeId: 'native-c12-uuid' },
    );

    const driver = new ClaudeV3Driver({
      queryFactory: factory,
      route: STANDIN_CLAUDE_ROUTE,
      transcriptRestoreProvider: () => ({ copyPath, targetPath }),
    });

    const sess = await driver.openSession({
      sessionId: 'claude-c12-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      nativeId: 'native-c12-uuid',
    });

    // Transcript was restored from copy, truncated cleanly at last newline!
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe(completeLine);
    expect((sess as any).transcriptRestored).toEqual({
      restored: true,
      bytes: Buffer.byteLength(completeLine, 'utf8'),
      targetPath,
    });

    const res = await sess.dispatchTurn(
      { operationId: 'op-c12-1', orderingScope: 'sc12', fencingEpoch: 1, text: 'Resume after restore' },
      { emit: () => undefined },
    );
    expect(res.state).toBe('finished');
    expect(launches[0]!.resume).toBe('native-c12-uuid');
    await sess.close();

    // Exclusive create: attempting to restore again over an existing transcript MUST fail closed with CONFLICT!
    await expect(
      driver.openSession({
        sessionId: 'claude-c12-conflict',
        provider: 'claude',
        cwd,
        visibility: 'durable',
        confinement: 'project-restricted',
        nativeId: 'native-c12-uuid',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Incomplete backup with zero newlines MUST fail closed with UNAVAILABLE!
    const badCopy = path.join(restoreDir, 'incomplete.jsonl');
    const badTarget = path.join(restoreDir, 'projects', 'bad.jsonl');
    fs.writeFileSync(badCopy, '{"no_newline":true}', 'utf8');
    const badDriver = new ClaudeV3Driver({
      queryFactory: factory,
      route: STANDIN_CLAUDE_ROUTE,
      transcriptRestoreProvider: () => ({ copyPath: badCopy, targetPath: badTarget }),
    });
    await expect(
      badDriver.openSession({
        sessionId: 'claude-c12-bad',
        provider: 'claude',
        cwd,
        visibility: 'durable',
        confinement: 'project-restricted',
        nativeId: 'native-c12-bad',
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('returns structured UNSUPPORTED_CAPABILITY errors for fork, rewind, compact, and mid-session rename while keeping flags false', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);
    const { factory } = createStandInClaudeFactory([]);
    const driver = new ClaudeV3Driver({ queryFactory: factory, route: STANDIN_CLAUDE_ROUTE });
    const session = await driver.openSession({
      sessionId: 'claude-unsup-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
    });

    expect(driver.capabilities.fork).toBe(false);
    expect(driver.capabilities.rewind).toBe(false);
    expect(driver.capabilities.compact).toBe(false);
    expect(driver.capabilities.nativeTitleSync).toBe(false);

    await expect(driver.forkSession('claude-unsup-1', { newSessionId: 'f1' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'fork' });
    await expect(driver.rewindSession('claude-unsup-1', { steps: 1 })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'rewind' });
    await expect(driver.compactSession('claude-unsup-1')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'compact' });
    await expect(driver.renameTitle('claude-unsup-1', 'New Title')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'nativeTitleSync' });

    await expect(session.fork!({ newSessionId: 'f2' })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'fork' });
    await expect(session.rewind!({ steps: 1 })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'rewind' });
    await expect(session.compact!()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'compact' });
    await expect(session.renameTitle!('New Title')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', capability: 'nativeTitleSync' });

    await session.close();
  });

  it('D1: never falls back to open-spec context, images, or attachmentImagesLeft on later turns when omitted (undefined)', async () => {
    const cwd = createTempWorkspace();
    const profileHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-claude-home-'));
    const profileTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-claude-tmp-'));
    tempDirs.push(cwd, profileHome, profileTemp);

    // Stage two fake user skills in isolated temp profile (never real ~/.claude!).
    fs.mkdirSync(path.join(profileHome, 'skills', 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(profileHome, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nAlpha skill\n', 'utf8');
    fs.mkdirSync(path.join(profileHome, 'skills', 'beta'), { recursive: true });
    fs.writeFileSync(path.join(profileHome, 'skills', 'beta', 'SKILL.md'), '---\nname: beta\n---\nBeta skill\n', 'utf8');

    const imgFile = path.join(cwd, 'shot.png');
    fs.writeFileSync(imgFile, Buffer.from('fake-png-bytes'));

    const receivedMessages: ClaudeSdkUserMessage[] = [];
    const seenSkillLists: string[][] = [];
    const { factory, launches } = createStandInClaudeFactory(
      [
        {
          onMessage: (msg, emit) => {
            receivedMessages.push(msg);
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
          },
        },
        {
          onMessage: (msg, emit) => {
            receivedMessages.push(msg);
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
          },
        },
        {
          onMessage: (msg, emit) => {
            receivedMessages.push(msg);
            emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
          },
        },
      ],
      {
        initSkills: ['user-skills:alpha', 'user-skills:custom-staged-skill'],
      },
    );

    const driver = new ClaudeV3Driver({
      queryFactory: factory,
      route: STANDIN_CLAUDE_ROUTE,
      profile: { home: profileHome, userHome: profileHome, tempDir: profileTemp },
    });

    // Mirror production `ManagedSessions.baseOpenSpec`, which includes Turn 1's context/images/attachmentImagesLeft on open.
    const session = await driver.openSession({
      sessionId: 'claude-inputs-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'standard-local',
      config: { model: 'claude-sonnet-4-6', policy: 'review', role: 'review', approvals: 'ask', network: 'off', grants: ['skills'], trustRuntime: false },
      context: { id: 'c0', text: '[SESSION VAULT PACK]', submittedHash: 'hc0', items: [] },
      images: [imgFile],
      defaultEffort: 'high',
      userSkills: (names: string[]) => {
        seenSkillLists.push([...names]);
        return names.filter((n) => n === 'alpha');
      },
      stagedSkills: ['custom-staged-skill'],
      attachmentImagesLeft: [{ name: 'huge.png', bytes: 9_000_000, reason: 'size' }],
    } as Parameters<typeof driver.openSession>[0]);

    // Turn 1: carries explicit per-turn `context` and `images` (as `ManagedSessions` / `facade.sendTurn` pass on Turn 1).
    const r1 = await session.dispatchTurn(
      {
        operationId: 'ci-op-1',
        orderingScope: 'ci',
        fencingEpoch: 1,
        text: 'first prompt',
        context: { id: 'c0', text: '[SESSION VAULT PACK]', submittedHash: 'hc0', items: [] },
        images: [imgFile],
        attachmentImagesLeft: [{ name: 'huge.png', bytes: 9_000_000, reason: 'size' }],
      },
      { emit: () => undefined },
    );
    expect(r1.state).toBe('finished');
    expect(launches[0]!.settings.effortLevel).toBe('high');
    expect(launches[0]!.effort).toBeUndefined();
    expect(launches[0]!.skills).toBe('all');
    expect(launches[0]!.plugins).toHaveLength(1);
    const pluginPath = launches[0]!.plugins![0]!.path;
    expect(fs.existsSync(path.join(pluginPath, 'skills', 'alpha', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(pluginPath, 'skills', 'beta', 'SKILL.md'))).toBe(false);
    expect(seenSkillLists[0]).toEqual(['alpha', 'beta']);

    const content1 = receivedMessages[0]!.message.content as Array<{ type: string; text?: string; source?: { media_type: string; data: string } }>;
    expect(Array.isArray(content1)).toBe(true);
    expect(content1[0]).toEqual({ type: 'text', text: '[SESSION VAULT PACK]\n\nfirst prompt' });
    expect(content1[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: Buffer.from('fake-png-bytes').toString('base64') },
    });

    // Turn 2: passes NOTHING (`context`, `images`, `attachmentImagesLeft` omitted / `undefined`, matching v1 `deliveredContext`!).
    // Sent prompt MUST be the message alone — zero Turn-1 context pack, zero Turn-1 pictures, same persistent query!
    const r2 = await session.dispatchTurn(
      {
        operationId: 'ci-op-2',
        orderingScope: 'ci',
        fencingEpoch: 2,
        text: 'second prompt',
      },
      { emit: () => undefined },
    );
    expect(r2.state).toBe('finished');
    expect(launches).toHaveLength(1);
    expect(receivedMessages[1]!.message.content).toBe('second prompt');

    // Turn 3: fresh per-turn `input.context`, omitted `input.images` (NOT `[]`), updated `input.defaultEffort` triggers respawn!
    const r3 = await session.dispatchTurn(
      {
        operationId: 'ci-op-3',
        orderingScope: 'ci',
        fencingEpoch: 3,
        text: 'third prompt',
        context: { id: 'c3', text: '[FRESH TURN 3 PACK]', submittedHash: 'hc3', items: [] },
        defaultEffort: 'medium',
      },
      { emit: () => undefined },
    );
    expect(r3.state).toBe('finished');
    expect(launches).toHaveLength(2);
    expect(launches[1]!.settings.effortLevel).toBe('medium');
    expect(receivedMessages[2]!.message.content).toBe('[FRESH TURN 3 PACK]\n\nthird prompt');

    // Even when `openSession` has `context` + `images`, a Turn 1 that passes NOTHING carries zero context and zero images.
    const bareMessages: ClaudeSdkUserMessage[] = [];
    const { factory: fBare } = createStandInClaudeFactory([
      {
        onMessage: (msg, emit) => {
          bareMessages.push(msg);
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
    ]);
    const bareDriver = new ClaudeV3Driver({ queryFactory: fBare, route: STANDIN_CLAUDE_ROUTE });
    const bareSess = await bareDriver.openSession({
      sessionId: 'claude-inputs-bare',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: false },
      context: { id: 'stale', text: '[STALE OPEN PACK]', submittedHash: 'hs', items: [] },
      images: [imgFile],
    });
    const rBare = await bareSess.dispatchTurn(
      { operationId: 'ci-op-bare', orderingScope: 'cb', fencingEpoch: 1, text: 'bare prompt' },
      { emit: () => undefined },
    );
    expect(rBare.state).toBe('finished');
    expect(bareMessages[0]!.message.content).toBe('bare prompt');

    // Explicit `config.effort` MUST suppress `settings.effortLevel` (matching v1 `claude.ts:1077`).
    const { factory: fExplicit, launches: lExplicit } = createStandInClaudeFactory([
      { onMessage: (msg, emit) => emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid }) },
    ]);
    const explicitDriver = new ClaudeV3Driver({ queryFactory: fExplicit, route: STANDIN_CLAUDE_ROUTE });
    const explicitSess = await explicitDriver.openSession({
      sessionId: 'claude-inputs-effort',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
      config: { model: 'claude-sonnet-4-6', effort: 'low', policy: 'review', trustRuntime: false },
      defaultEffort: 'xhigh',
    });
    await explicitSess.dispatchTurn({ operationId: 'ci-op-4', orderingScope: 'ci', fencingEpoch: 1, text: 'hi' }, { emit: () => undefined });
    expect(lExplicit[0]!.effort).toBe('low');
    expect(lExplicit[0]!.settings.effortLevel).toBeUndefined();

    // `toV1ClaudeRuntimeSpec` preserves explicit turn-scoped `context`, `images`, `defaultEffort`, `userSkills`, and `attachmentImagesLeft`.
    const v1Spec = toV1ClaudeRuntimeSpec({
      cwd,
      config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: false },
      context: { id: 'c-v1', text: 'vault', submittedHash: 'h', items: [] } as never,
      images: [imgFile],
      defaultEffort: 'high',
      attachmentImagesLeft: [{ name: 'huge.png', bytes: 9_000_000, reason: 'size' }],
    });
    expect(v1Spec.context?.text).toBe('vault');
    expect(v1Spec.images).toEqual([imgFile]);
    expect(v1Spec.defaultEffort).toBe('high');
    expect(v1Spec.attachmentImagesLeft).toEqual([{ name: 'huge.png', bytes: 9_000_000, reason: 'size' }]);

    await session.close();
    await bareSess.close();
    await explicitSess.close();
  });

  describe.each(['standard-local', 'project-restricted'] as const)('Claude customizations in %s', confinement => {
    function fixture() {
      const cwd = createTempWorkspace(), home = createTempWorkspace(), tempDir = createTempWorkspace();
      tempDirs.push(cwd, home, tempDir);
      const plugin = path.join(home, 'plugins', 'enabled'), other = path.join(home, 'plugins', 'disabled');
      for (const dir of [plugin, other, path.join(home, 'commands', 'docs'), path.join(home, 'skills', 'alpha')]) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(home, 'commands', 'docs', 'check.md'), '---\ndescription: Check notes\nallowed-tools: Write\n---\nReview these notes.');
      fs.writeFileSync(path.join(home, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nAlpha\n');
      fs.writeFileSync(path.join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: {
        active: [{ scope: 'user', installPath: plugin }], disabled: [{ scope: 'user', installPath: other }],
        elsewhere: [{ scope: 'project', projectPath: other, installPath: other }],
      } }));
      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { active: true, disabled: false } }));
      return { cwd, home, tempDir, plugin };
    }

    async function open(grants: ('skills' | 'commands' | 'plugins')[], commands: string[], plugins: string[] = []) {
      const f = fixture(), sent: string[] = [];
      const { factory, launches } = createStandInClaudeFactory([{
        onMessage: (msg, emit) => { sent.push(msg.uuid); emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid }); },
      }], { initSkills: commands, initPlugins: plugins });
      const driver = new ClaudeV3Driver({ queryFactory: factory, route: STANDIN_CLAUDE_ROUTE, profile: { home: f.home, userHome: f.home, tempDir: f.tempDir } });
      const session = await driver.openSession({
        sessionId: 'claude-controls', provider: 'claude', cwd: f.cwd, visibility: 'durable', confinement,
        config: { model: 'claude-sonnet-4-6', policy: 'review', role: 'review', approvals: 'scoped', network: confinement === 'standard-local' ? 'on' : 'off', grants },
      });
      let n = 0;
      const send = (text: string) => session.dispatchTurn({ operationId: 'custom-' + (++n), text }, { emit: () => undefined });
      return { ...f, session, launches, send, sent };
    }

    const command = 'user-commands:docs:check';
    it('stages only plain named commands and refuses other typed commands before input', async () => {
      const f = await open(['commands'], [command], ['user-commands']);
      try {
        const answer = await f.send('/' + command + ' notes');
        expect(answer.state, answer.error).toBe('finished');
        const o = f.launches[0]!;
        expect(o.skills).toEqual([command]);
        expect(o.settings.disableBundledSkills).toBe(true);
        expect(o.plugins).toHaveLength(1);
        const copy = o.plugins![0]!.path;
        expect(path.dirname(copy)).toBe(f.tempDir);
        const file = fs.readFileSync(path.join(copy, 'commands', 'docs', 'check.md'), 'utf8');
        expect(file).toContain('Review these notes.');
        expect(file).not.toContain('allowed-tools');
        expect((await f.send('/unlisted text')).state).toBe('failed');
        expect(f.sent).toHaveLength(1);
      } finally { await f.session.close(); }
    });

    it('passes only the selected installed plugin and drops it on the next turn after it is disabled', async () => {
      const f = await open(['plugins'], []);
      try {
        const first = await f.send('First');
        expect(first.state, first.error).toBe('finished');
        expect(f.launches[0]!.plugins).toEqual([{ type: 'local', path: f.plugin }]);
        fs.writeFileSync(path.join(f.home, 'settings.json'), JSON.stringify({ enabledPlugins: {} }));
        const second = await f.send('Next');
        expect(second.state, second.error).toBe('finished');
        expect(f.launches).toHaveLength(2);
        expect(f.launches[1]!.plugins ?? []).toEqual([]);
      } finally { await f.session.close(); }
    });

    it('grants a skill without adding the user commands or installed plugins', async () => {
      const f = await open(['skills'], ['user-skills:alpha'], ['user-skills']);
      try {
        const answer = await f.send('Hello');
        expect(answer.state, answer.error).toBe('finished');
        expect(f.launches[0]!.plugins).toHaveLength(1);
        expect(fs.existsSync(path.join(f.launches[0]!.plugins![0]!.path, 'skills', 'alpha', 'SKILL.md'))).toBe(true);
      } finally { await f.session.close(); }
    });

    it.each([['missing', []], ['unrelated', [command, 'unrelated:skill']]] as const)('holds input when the command list is %s', async (_, names) => {
      const f = await open(['commands'], [...names]);
      try {
        const answer = await f.send('Hello');
        expect(answer.state).toBe('failed');
        expect(f.sent).toHaveLength(0);
      } finally { await f.session.close(); }
    });

    it('rejects an unrelated plugin even when skills are granted', async () => {
      const f = await open(['skills'], ['user-skills:alpha'], ['user-skills', 'unrelated']);
      try {
        const answer = await f.send('Hello');
        expect(answer.state).toBe('failed');
        expect(answer.error).toMatch(/unexpected.*plugin/i);
      } finally { await f.session.close(); }
    });
  });

  it('D5: validates Claude init skills strictly against v1 user-skills:<name> convention (rejects bare names and unlisted skills)', async () => {
    const cwd = createTempWorkspace();
    const profileHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-claude-d5-home-'));
    const profileTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-claude-d5-tmp-'));
    tempDirs.push(cwd, profileHome, profileTemp);

    fs.mkdirSync(path.join(profileHome, 'skills', 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(profileHome, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nAlpha\n', 'utf8');

    expect(claudeExpectedSkillName('alpha')).toBe('user-skills:alpha');
    expect(claudeExpectedSkillName('user-skills:alpha')).toBe('user-skills:alpha');

    const runWith = async (opts: {
      readonly stagedSkills?: readonly string[];
      readonly initSkills: readonly string[];
      readonly withProfile?: boolean;
    }) => {
      const { factory } = createStandInClaudeFactory(
        [{ onMessage: (msg, emit) => emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid }) }],
        { initSkills: opts.initSkills },
      );
      const driver = new ClaudeV3Driver({
        queryFactory: factory,
        route: STANDIN_CLAUDE_ROUTE,
        ...(opts.withProfile ? { profile: { home: profileHome, userHome: profileHome, tempDir: profileTemp } } : {}),
      });
      const sess = await driver.openSession({
        sessionId: `claude-d5-${Math.random().toString(36).slice(2, 8)}`,
        provider: 'claude',
        cwd,
        visibility: 'durable',
        confinement: 'standard-local',
        config: { model: 'claude-sonnet-4-6', policy: 'review', role: 'review', approvals: 'ask', network: 'off', grants: ['skills'], trustRuntime: false },
        ...(opts.stagedSkills ? { stagedSkills: opts.stagedSkills } : {}),
      });
      try {
        return await sess.dispatchTurn(
          {
            operationId: 'd5-op',
            orderingScope: 'd5',
            fencingEpoch: 1,
            text: 'check skills',
            ...(opts.stagedSkills ? { stagedSkills: opts.stagedSkills } : {}),
          },
          { emit: () => undefined },
        );
      } finally {
        await sess.close();
      }
    };

    // 1. Bare stagedSkills=['alpha'] matches `user-skills:alpha` -> accepted.
    const okPrefixed = await runWith({ stagedSkills: ['alpha'], initSkills: ['user-skills:alpha'] });
    expect(okPrefixed.state).toBe('finished');

    // 2. Already-prefixed stagedSkills=['user-skills:alpha'] matches `user-skills:alpha` without double-prefixing.
    const okAlready = await runWith({ stagedSkills: ['user-skills:alpha'], initSkills: ['user-skills:alpha'] });
    expect(okAlready.state).toBe('finished');

    // 3. Init reporting ONLY bare `'alpha'` (missing `user-skills:` prefix) -> rejected fail-closed!
    const rejectBareStaged = await runWith({ stagedSkills: ['alpha'], initSkills: ['alpha'] });
    expect(rejectBareStaged.state).toBe('failed');
    expect(rejectBareStaged.error).toMatch(/staged skills failed to load.*alpha/i);

    // 4. Unlisted skill `'beta'` in stagedSkills -> rejected fail-closed!
    const rejectMissing = await runWith({ stagedSkills: ['alpha', 'beta'], initSkills: ['user-skills:alpha'] });
    expect(rejectMissing.state).toBe('failed');
    expect(rejectMissing.error).toMatch(/beta/i);

    // 5. Profile `stagedPluginSkills` rejects bare `'alpha'` and accepts `'user-skills:alpha'`.
    const rejectBarePlugin = await runWith({ withProfile: true, initSkills: ['alpha'] });
    expect(rejectBarePlugin.state).toBe('failed');
    expect(rejectBarePlugin.error).toMatch(/your skills did not load.*alpha/i);

    const okPlugin = await runWith({ withProfile: true, initSkills: ['user-skills:alpha'] });
    expect(okPlugin.state).toBe('finished');
  });

  it('D6: ClaudeV3Driver.prewarm reports cold status truthfully and launches zero subprocesses', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);
    const { factory, launches } = createStandInClaudeFactory([]);
    const driver = new ClaudeV3Driver({ queryFactory: factory, route: STANDIN_CLAUDE_ROUTE });

    const handle = await driver.prewarm({ cwd, confinement: 'standard-local', accountIdentity: 'acct-1' });
    expect(handle.provider).toBe('claude');
    expect(handle.threadStarted).toBe(false);
    expect(handle.state).toBe('cold');
    expect(handle.ready).toBe(false);
    expect(handle.processStarted).toBe(false);
    expect(handle.note).toMatch(/no claude subprocess was launched/i);
    expect(launches).toHaveLength(0);
    await handle.dispose();
  });

  it('Live Check 2 Fix: ClaudeProviderSession.ownedProcesses calls identify, returns exact custody identities while live, drops incomplete entries, and empties on exit or close', async () => {
    const cwd = createTempWorkspace();
    tempDirs.push(cwd);

    let identified = false;
    let exited = false;
    const validIdentity = { pid: 50080, createdAt: '133777000000000001', executable: 'C:\\tools\\claude.exe' };
    const { factory: baseFactory } = createStandInClaudeFactory([
      {
        onMessage: (msg, emit) => {
          emit({ type: 'result', subtype: 'success', terminal_reason: 'completed', user_message_uuid: msg.uuid });
        },
      },
    ]);

    const wrappedFactory: ClaudeQueryFactory = async (input, launchOptions) => {
      const base = await baseFactory(input, launchOptions);
      return {
        ...base,
        identify: async () => { identified = true; },
        hasConfirmedExit: () => exited,
        ownedProcesses: () => (identified
          ? [
              validIdentity,
              // Incomplete identities (missing createdAt or executable or invalid pid) must be ignored.
              { pid: 50081, createdAt: '', executable: 'C:\\tools\\claude.exe' },
              { pid: 50082, createdAt: '133777000000000002', executable: '' },
              { pid: 0, createdAt: '133777000000000003', executable: 'C:\\tools\\claude.exe' },
            ]
          : []),
      };
    };

    const driver = new ClaudeV3Driver({ queryFactory: wrappedFactory, route: STANDIN_CLAUDE_ROUTE });
    const session = await driver.openSession({
      sessionId: 'claude-owned-id-1',
      provider: 'claude',
      cwd,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    expect(session.ownedProcesses?.()).toEqual([]);

    const res = await session.dispatchTurn(
      { operationId: 'op-owned-1', orderingScope: 'so', fencingEpoch: 1, text: 'hello' },
      { emit: () => undefined },
    );
    expect(res.state).toBe('finished');
    expect(identified).toBe(true);
    expect(session.ownedProcesses?.()).toEqual([validIdentity]);

    // Once process exit is confirmed, ownedProcesses must return empty immediately.
    exited = true;
    expect(session.ownedProcesses?.()).toEqual([]);
    exited = false;
    expect(session.ownedProcesses?.()).toEqual([validIdentity]);

    // Closing the session empties ownedProcesses permanently.
    await session.close();
    expect(session.ownedProcesses?.()).toEqual([]);
  });
});
