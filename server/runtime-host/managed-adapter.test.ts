import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AllowedBackend } from '../../shared/runtime-contract-v2.js';
import type { ManagedRuntimeHostStreamEvent, ManagedRuntimeTurnState } from '../../shared/native-architecture-contracts.js';
import { LatticeDbClient } from '../db/lattice-client.js';
import type { ProcessHost } from '../process/host.js';
import type { ProviderCapabilities, ProviderDriver, ProviderSession } from '../providers/v3/contract.js';
import { RuntimeHostServer } from './host-process.js';
import {
  ALLOWED_MANAGED_RUNTIME_BACKENDS,
  ManagedRuntimeHostAdapter,
  RuntimeHostUnavailableError,
  type ManagedRuntimeApprovalEvent,
  type ManagedRuntimeInputEvent,
  type ManagedRuntimeNiiCardEvent,
  type ManagedRuntimeUsageEvent,
  type ManagedRuntimeTurnToolEvent,
} from './managed-adapter.js';
import { SupervisedRuntimeHostClient } from './supervised-client.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeInteractiveDriver(): ProviderDriver {
  const capabilities: ProviderCapabilities = {
    streaming: true,
    cooperativeStop: true,
    interactiveApprovals: true,
    interactiveQuestions: true,
    hostTools: true,
    mcpGating: true,
    mcpReadOnly: true,
    attachments: true,
    directImages: false,
    toolPictures: true,
    nativeTitleSync: true,
    ephemeralHelperMode: true,
    backgroundTasks: false,
    subagents: false,
    fork: false,
    rewind: false,
    compact: false,
    confinementModes: ['read-only', 'project-restricted', 'standard-local'],
  };

  return {
    id: 'claude',
    lifecycle: 'persistent',
    capabilities,
    async respondControl() {
      return { accepted: true, state: 'resolved' };
    },
    async renameTitle(_sessionId, title) {
      return { synced: true, title };
    },
    async openSession(spec): Promise<ProviderSession> {
      let currentTitle = spec.title ?? 'Untitled';
      return {
        sessionId: spec.sessionId,
        provider: spec.provider,
        lifecycle: 'persistent',
        visibility: spec.visibility,
        ...(spec.accountIdentity ? { accountIdentity: spec.accountIdentity } : {}),
        nativeId: spec.nativeId ?? `native-${spec.sessionId}`,
        capabilities,
        async renameTitle(title: string) {
          currentTitle = title;
          return { synced: true, title: currentTitle };
        },
        async respondControl(resp) {
          return { accepted: resp.requestId !== 'already-closed', state: 'resolved' };
        },
        async dispatchTurn(input, sink) {
          sink.acknowledged?.(`turn-${input.operationId}`);
          sink.emit({
            kind: 'card',
            cardId: '11111111-1111-4111-8111-111111111111',
            cardType: 'question',
            rev: 1,
            state: 'open',
            title: 'Deployment approval',
          });

          // 1. Turn-scoped host_tool_call RPC -> allowed tool succeeds, ungranted tool is refused fail-closed!
          const allowedRes = await sink.invokeHostTool!({
            callId: 'ht-allowed-1',
            toolName: 'vault_read',
            input: { note: 'plan.md' },
          });
          const deniedRes = await sink.invokeHostTool!({
            callId: 'ht-denied-1',
            toolName: 'forbidden_tool',
            input: {},
          });

          // 2. Protocol-real approval request resolved in-host by requestId (ZERO child stdin injection!).
          let approvalDecision = '';
          await new Promise<void>((resolve) => {
            sink.requestControl!(
              {
                requestId: 'apr-real-1',
                sessionId: spec.sessionId,
                operationId: input.operationId,
                kind: 'approval',
                title: 'Run build command',
                detail: 'npm run build',
                scope: 'workspace',
                decisions: ['allow-once', 'deny'],
                createdAt: new Date().toISOString(),
              },
              async (resp) => {
                approvalDecision = resp.decision;
                resolve();
                return { accepted: true, state: 'resolved' };
              },
            );
          });

          // 3. Protocol-real input/question request resolved in-host by requestId.
          let inputBranch = '';
          await new Promise<void>((resolve) => {
            sink.requestControl!(
              {
                requestId: 'inp-real-1',
                sessionId: spec.sessionId,
                operationId: input.operationId,
                kind: 'question',
                title: 'Enter target branch',
                detail: 'Choose target branch',
                scope: 'workspace',
                decisions: ['answer'],
                questions: [{ id: 'branch', question: 'Target branch?', options: ['main', 'release'] }],
                createdAt: new Date().toISOString(),
              },
              async (resp) => {
                inputBranch = resp.answers?.branch?.[0] ?? '';
                resolve();
                return { accepted: true, state: 'resolved' };
              },
            );
          });

          const finalText = `PROTOCOL_REAL_OK:${approvalDecision}:${inputBranch}:allowed=${allowedRes.text}:denied=${String(deniedRes.success)}`;
          // the turn's token report, as the Claude driver emits it from the result
          sink.emit({ kind: 'usage', inputTokens: 2400, outputTokens: 520, cachedTokens: 8000, cacheWriteTokens: 600, costUsd: 0.0123 });
          sink.emit({ kind: 'text', text: finalText });
          return {
            operationId: input.operationId,
            state: 'finished',
            nativeTurnId: `turn-${input.operationId}`,
            text: finalText,
            executionEnded: true,
            resourceState: 'resources_released',
          };
        },
        async cancelTurn() {
          return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
        },
        async close() { /* noop */ },
      };
    },
  };
}

describe('ManagedRuntimeHostAdapter (protocol-real session RPCs, 6 providers, cursor refusal, Phase 0/1 & reconciliation)', () => {
  const tempDirs: string[] = [];
  const hosts: SupervisedRuntimeHostClient[] = [];
  const servers: RuntimeHostServer[] = [];
  const dbs: LatticeDbClient[] = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (hosts.length > 0) {
      await hosts.pop()?.shutdown().catch(() => undefined);
    }
    while (servers.length > 0) {
      await servers.pop()?.close().catch(() => undefined);
    }
    while (dbs.length > 0) {
      await dbs.pop()?.close().catch(() => undefined);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('executes stand-in turns across all 6 allowed providers with subscription auth env isolation, cwd/permission scoping, and permanent cursor refusal', async () => {
    const root = mkTemp('lattice-a2-providers-');
    const journalDir = path.join(root, 'journal');
    const allowedDir = path.join(root, 'workspace');
    const protectedDir = path.join(root, 'secrets');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(protectedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const fixtureScript = path.join(root, 'standin-provider.mjs');
    fs.writeFileSync(
      fixtureScript,
      `
const payload = {
  backend: process.env.LATTICE_PROVIDER_BACKEND,
  authMode: process.env.LATTICE_SUBSCRIPTION_AUTH_MODE,
  policyMode: process.env.LATTICE_POLICY_MODE,
  networkMode: process.env.LATTICE_NETWORK_MODE,
  turnToolsEnabled: process.env.LATTICE_TURN_TOOLS_ENABLED ?? null,
  hasClaudeConfig: Boolean(process.env.CLAUDE_CONFIG_DIR),
  hasAnthropicKey: Boolean(process.env.ANTHROPIC_API_KEY),
  hasCodexHome: Boolean(process.env.CODEX_HOME),
  hasGeminiHome: Boolean(process.env.GEMINI_CLI_HOME),
  hasGrokHome: Boolean(process.env.GROK_HOME),
  hasOpenCodeDir: Boolean(process.env.OPENCODE_CONFIG_DIR),
  hasLocalEndpoint: Boolean(process.env.LATTICE_LOCAL_ENDPOINT),
  hasCursorEnv: Object.keys(process.env).some((k) => k.toUpperCase().startsWith('CURSOR_')),
  cwd: process.cwd(),
};
process.stdout.write(JSON.stringify(payload) + '\\n');
process.exit(0);
`,
      'utf8',
    );

    const host = new SupervisedRuntimeHostClient({
      journalDir,
      backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid',
    });
    hosts.push(host);
    await host.start();
    expect(host.connected).toBe(true);

    const adapter = new ManagedRuntimeHostAdapter({
      host,
      allowedRoots: [allowedDir],
      protectedRoots: [protectedDir],
    });
    expect(adapter.availability().available).toBe(true);
    expect(adapter.availability().mode).toBe('live-out-of-process-host');

    for (const bad of ['cursor', 'cursor_removed', 'unknown-provider']) {
      await expect(
        adapter.execute({
          operationId: `op-bad-${bad}`,
          orderingScope: `scope-bad-${bad}`,
          sessionId: 'sess-bad',
          backend: bad as unknown as AllowedBackend,
          fencingEpoch: 1,
          executablePath: process.execPath,
          args: [fixtureScript],
          cwd: allowedDir,
        }),
      ).rejects.toMatchObject({
        code: bad.startsWith('cursor') ? 'RETIRED_BACKEND' : 'UNSUPPORTED_BACKEND',
      });
    }

    await expect(
      adapter.execute({
        operationId: 'op-outside-cwd',
        orderingScope: 'scope-cwd',
        sessionId: 'sess-cwd',
        backend: 'claude',
        fencingEpoch: 1,
        executablePath: process.execPath,
        args: [fixtureScript],
        cwd: outsideDir,
      }),
    ).rejects.toMatchObject({ code: 'CWD_OUT_OF_SCOPE' });

    await expect(
      adapter.execute({
        operationId: 'op-protected-cwd',
        orderingScope: 'scope-cwd',
        sessionId: 'sess-cwd',
        backend: 'claude',
        fencingEpoch: 1,
        executablePath: process.execPath,
        args: [fixtureScript],
        cwd: protectedDir,
      }),
    ).rejects.toMatchObject({ code: 'CWD_PROTECTED_ROOT' });

    expect(ALLOWED_MANAGED_RUNTIME_BACKENDS).toEqual(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']);

    const sharedEnv: Record<string, string> = {
      ...Object.fromEntries(Object.entries(process.env).filter((kv): kv is [string, string] => typeof kv[1] === 'string')),
      CLAUDE_CONFIG_DIR: path.join(root, 'cfg-claude'),
      ANTHROPIC_API_KEY: 'sk-ant-ambient-should-not-leak-in-subscription',
      CODEX_HOME: path.join(root, 'cfg-codex'),
      GEMINI_CLI_HOME: path.join(root, 'cfg-gemini'),
      GROK_HOME: path.join(root, 'cfg-grok'),
      OPENCODE_CONFIG_DIR: path.join(root, 'cfg-opencode'),
      LATTICE_LOCAL_ENDPOINT: 'http://127.0.0.1:11434',
      CURSOR_API_KEY: 'cursor-must-never-propagate',
    };

    for (const backend of ALLOWED_MANAGED_RUNTIME_BACKENDS) {
      const authMode = backend === 'local' ? 'local_endpoint' : 'subscription';
      const handle = await adapter.execute(
        {
          operationId: `op-provider-${backend}`,
          orderingScope: `scope-provider-${backend}`,
          sessionId: `sess-${backend}`,
          backend,
          fencingEpoch: 1,
          executablePath: process.execPath,
          args: [fixtureScript],
          cwd: allowedDir,
          env: sharedEnv,
          extraEnvAllowlist: ['CURSOR_API_KEY'],
          subscriptionAuthMode: authMode,
          turnToolsEnabled: true,
          timeoutMs: 10_000,
        },
        {
          permissions: { policyMode: 'workspace', network: 'off', approvals: 'scoped' },
          contextMetadata: { projectId: 'proj_demo', conversationId: 'conv_demo', agentId: 'agent_demo' },
        },
      );

      const res = await handle.result;
      expect(res.backend).toBe(backend);
      expect(res.resultState).toBe('succeeded');
      expect(res.executionState).toBe('execution_ended');
      expect(res.resourceState).toBe('resources_released');
      expect(res.exitCode).toBe(0);

      const observed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      expect(observed.backend).toBe(backend);
      expect(observed.authMode).toBe(authMode);
      expect(observed.policyMode).toBe('workspace');
      expect(observed.networkMode).toBe('off');
      expect(observed.turnToolsEnabled).toBe('1');
      expect(observed.hasCursorEnv).toBe(false);
      if (backend === 'claude') {
        expect(observed.hasClaudeConfig).toBe(true);
        expect(observed.hasAnthropicKey).toBe(false);
        expect(observed.hasCodexHome).toBe(false);
      } else if (backend === 'codex') {
        expect(observed.hasCodexHome).toBe(true);
        expect(observed.hasClaudeConfig).toBe(false);
      } else if (backend === 'antigravity') {
        expect(observed.hasGeminiHome).toBe(true);
      } else if (backend === 'grok') {
        expect(observed.hasGrokHome).toBe(true);
      } else if (backend === 'opencode') {
        expect(observed.hasOpenCodeDir).toBe(true);
      } else if (backend === 'local') {
        expect(observed.hasLocalEndpoint).toBe(true);
      }
    }
  }, 45_000);

  it('runs protocol-real session RPCs (openSession, dispatchSessionTurn, respondControl, host_tool_call, renameSession, closeSession) with Phase 0/1 enforcement', async () => {
    const root = mkTemp('lattice-a2-session-rpc-');
    const journalDir = path.join(root, 'journal');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(workDir, { recursive: true });

    const server = new RuntimeHostServer({
      journalDir,
      drivers: [makeInteractiveDriver()],
      processHostOptions: { backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid' },
    });
    servers.push(server);
    await server.start();

    const host = new SupervisedRuntimeHostClient({
      journalDir,
      attachExisting: { endpoint: server.endpoint, authToken: server.authToken },
    });
    hosts.push(host);
    await host.start();

    const adapter = new ManagedRuntimeHostAdapter({ host, allowedRoots: [workDir] });

    const acquired = await adapter.acquireSession({
      sessionId: 'sess-proto-1',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      accountIdentity: 'acct-primary',
    });
    expect(acquired.open).toBe(false);
    expect(acquired.capabilities.interactiveApprovals).toBe(true);

    const opened = await adapter.openSession({
      sessionId: 'sess-proto-1',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      accountIdentity: 'acct-primary',
      title: 'Initial Title',
    });
    expect(opened.open).toBe(true);
    expect(opened.nativeId).toBe('native-sess-proto-1');

    const renamed = await adapter.renameSession('sess-proto-1', 'Protocol Real Title');
    expect(renamed).toEqual({ synced: true, title: 'Protocol Real Title' });

    const states: ManagedRuntimeTurnState[] = [];
    const toolEvents: ManagedRuntimeTurnToolEvent[] = [];
    const approvalEvents: ManagedRuntimeApprovalEvent[] = [];
    const inputEvents: ManagedRuntimeInputEvent[] = [];
    const niiEvents: ManagedRuntimeNiiCardEvent[] = [];
    const usageEvents: ManagedRuntimeUsageEvent[] = [];
    const allEvents: ManagedRuntimeHostStreamEvent[] = [];

    let approvalSeen!: () => void;
    const approvalPromise = new Promise<void>((r) => { approvalSeen = r; });
    let inputSeen!: () => void;
    const inputPromise = new Promise<void>((r) => { inputSeen = r; });

    const handle = await adapter.dispatchSessionTurn(
      {
        operationId: 'op-session-rpc-1',
        orderingScope: 'scope-session-rpc',
        sessionId: 'sess-proto-1',
        provider: 'claude',
        cwd: workDir,
        fencingEpoch: 1,
        text: 'Deploy release',
        hostToolNames: ['vault_read'],
      },
      {
        hostToolHandler: async (call) => ({
          success: true,
          text: `read:${call.toolName}:${JSON.stringify(call.input)}`,
        }),
        callbacks: {
          onStateChange: (s) => states.push(s),
          onTurnTool: (e) => toolEvents.push(e),
          onApproval: (e) => {
            approvalEvents.push(e);
            if (e.kind === 'approval_request') approvalSeen();
          },
          onInput: (e) => {
            inputEvents.push(e);
            if (e.kind === 'input_request') inputSeen();
          },
          onNiiCard: (e) => niiEvents.push(e),
          onUsage: (u) => usageEvents.push(u),
        },
      },
    );

    // Phase 1 entered: fallback is strictly forbidden!
    expect(handle.phase).toBe('phase1');
    expect(handle.canFallback).toBe(false);
    expect(() => adapter.ledger.assertFallbackAllowed('op-session-rpc-1')).toThrowError(/FORBIDDEN/i);

    const unsub = handle.onEvent((evt) => allEvents.push(evt));

    // Pause #1: approval request arrives via typed IPC -> resolved via respondControl RPC (NOT stdin!).
    await approvalPromise;
    expect(handle.state).toBe('awaiting_approval');
    // An unknown request must stop at the host. The session fallback would instead
    // return a negative receipt, which does not prove the request stayed on this turn.
    await expect(handle.respondApproval('already-closed', 'allow-once')).rejects.toMatchObject({ code: 'CONTROL_NOT_FOUND' });
    expect(handle.state).toBe('awaiting_approval');
    const aprRes = await handle.respondApproval('apr-real-1', 'allow-once', 'approved via RPC');
    expect(aprRes).toEqual({ accepted: true, state: 'resolved' });

    // Pause #2: question request arrives via typed IPC -> resolved via respondControl RPC (NOT stdin!).
    await inputPromise;
    expect(handle.state).toBe('awaiting_input');
    await expect(handle.respondInput('already-closed', { branch: ['release'] })).rejects.toMatchObject({ code: 'CONTROL_NOT_FOUND' });
    expect(handle.state).toBe('awaiting_input');
    const inpRes = await handle.respondInput('inp-real-1', { branch: ['main'] });
    expect(inpRes).toEqual({ accepted: true, state: 'resolved' });

    const result = await handle.result;
    unsub();

    expect(result.resultState).toBe('succeeded');
    expect(result.executionState).toBe('execution_ended');
    expect(result.resourceState).toBe('resources_released');
    expect(result.stdout).toContain('PROTOCOL_REAL_OK:allow-once:main:allowed=read:vault_read:{"note":"plan.md"}:denied=false');
    expect(toolEvents.map((e) => e.phase)).toEqual(['call', 'result']);
    expect(niiEvents).toHaveLength(1);
    expect(niiEvents[0]?.componentId).toBe('11111111-1111-4111-8111-111111111111');
    // the driver's usage report crosses the host to the service (2026-12-10: it was journaled and dropped)
    expect(usageEvents).toEqual([{ inputTokens: 2400, outputTokens: 520, cachedTokens: 8000, cacheWriteTokens: 600, costUsd: 0.0123 }]);
    expect(approvalEvents.map((e) => e.kind)).toEqual(['approval_request', 'approval_resolved']);
    expect(inputEvents.map((e) => e.kind)).toEqual(['input_request', 'input_resolved']);
    expect(approvalEvents[1]).toMatchObject({ requestId: 'apr-real-1', decision: 'allow-once', receipt: 'resolved:allow-once' });
    expect(inputEvents[1]).toMatchObject({ requestId: 'inp-real-1', decision: 'answer', receipt: 'resolved:answer' });
    expect(allEvents.some((e) => (e.payload as { requestId?: string } | undefined)?.requestId === 'already-closed')).toBe(false);
    expect(states).toContain('awaiting_approval');
    expect(states).toContain('awaiting_input');
    expect(states[states.length - 1]).toBe('completed');
    expect(allEvents.some((e) => e.type === 'progress')).toBe(true);

    const closed = await adapter.closeSession('sess-proto-1', 'test_done');
    expect(closed).toEqual({ closed: true });
  }, 25_000);

  it.each(['after-ack', 'before-ack', 'pooled', 'pooled-without-owner', 'completed', 'finished-during-cancel', 'released', 'unconfirmed', 'still-running', 'missing-owner', 'independent'] as const)(
    'cooperative stop fences only the interrupted operation until positive evidence (%s)', async scenario => {
      const root = mkTemp('lattice-stop-resume-'), journalDir = path.join(root, 'journal');
      const driver = makeInteractiveDriver(), open = driver.openSession.bind(driver);
      let finish!: () => void, dispatches = 0;
      const stopped = new Promise<void>(resolve => { finish = resolve; });
      const server = new RuntimeHostServer({
        journalDir,
        drivers: [{ ...driver, async openSession(spec) {
          const session = await open(spec);
          return {
            ...session,
            lifecycle: scenario.startsWith('pooled') ? 'pooled' : session.lifecycle,
            ownedProcesses: () => scenario === 'missing-owner' || scenario === 'pooled-without-owner' ? [] : [{ pid: process.pid, createdAt: '133777000000000001', executable: process.execPath }],
            async dispatchTurn(input, sink) {
              dispatches++;
              sink.acknowledged?.(input.operationId);
              if (dispatches === 1) await stopped;
              return {
                operationId: input.operationId,
                state: dispatches > 1 || scenario === 'completed' || scenario === 'finished-during-cancel' ? 'finished' : 'interrupted',
                executionEnded: scenario !== 'still-running',
                resourceState: scenario === 'released' ? 'resources_released' : scenario === 'unconfirmed' ? 'release_unconfirmed' : 'release_pending',
              };
            },
            async cancelTurn() {
              if (scenario === 'before-ack' || scenario === 'finished-during-cancel') { finish(); await sleep(25); }
              if (scenario === 'finished-during-cancel') return { cancelled: false, cooperative: true, executionEnded: false, resourcesReleased: false };
              return { cancelled: true, cooperative: true, executionEnded: false, resourcesReleased: false };
            },
          };
        } }],
      });
      servers.push(server);
      await server.start();
      const host = new SupervisedRuntimeHostClient({ journalDir, attachExisting: { endpoint: server.endpoint, authToken: server.authToken } });
      hosts.push(host);
      await host.start();
      const adapter = new ManagedRuntimeHostAdapter({ host, allowedRoots: [root] });
      const session = { sessionId: 'continued', provider: 'claude' as const, cwd: root };
      await adapter.openSession({ ...session, visibility: 'durable', confinement: 'project-restricted' });
      const send = (n: number) => adapter.dispatchSessionTurn({ ...session, operationId: 'op-' + n, orderingScope: 'one', fencingEpoch: n, text: 'fixture' });
      const first = await send(1);
      const receipt = await first.cancel!({ cooperative: true });
      expect(receipt.resourcesReleased).toBe(false);
      if (scenario === 'finished-during-cancel') expect(receipt).toMatchObject({ cancelled: false, executionEnded: true });
      if (scenario !== 'before-ack' && scenario !== 'finished-during-cancel') {
        expect(host.isScopeQuarantined('one')).toBe(true);
        await expect(send(2)).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED' });
        expect(dispatches).toBe(1);
        if (scenario === 'independent') host.quarantineScope('one', 'An independent release remains unconfirmed.');
        finish();
      }
      const result = await first.result;
      expect(result.resultState).toBe(scenario === 'completed' || scenario === 'finished-during-cancel' ? 'succeeded' : 'cancelled');
      if (scenario === 'completed') {
        const late = await first.cancel!({ cooperative: true });
        expect(late).toEqual({ cancelled: false, cooperative: true, executionEnded: true, resourcesReleased: false });
        expect(host.isScopeQuarantined('one')).toBe(false);
      }
      expect(result.resourceState).toBe(scenario === 'released' ? 'resources_released' : scenario === 'unconfirmed' ? 'release_unconfirmed' : 'release_pending');
      if (['unconfirmed', 'still-running', 'missing-owner', 'pooled-without-owner', 'independent'].includes(scenario)) {
        expect(host.isScopeQuarantined('one')).toBe(true);
        await expect(send(3)).rejects.toMatchObject({ code: 'SCOPE_FENCE_QUARANTINED' });
        expect(dispatches).toBe(1);
      } else {
        expect(host.isScopeQuarantined('one')).toBe(false);
        expect((await (await send(3)).result).resultState).toBe('succeeded');
        expect(dispatches).toBe(2);
      }
    }, 15_000,
  );

  it('supports cancellation with confirmed executionEnded & resourcesReleased, conservative reconciliation on disconnect, and Phase 0 fallback when host is unavailable', async () => {
    const root = mkTemp('lattice-a2-cancel-fallback-');
    const journalDir = path.join(root, 'journal');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(workDir, { recursive: true });

    // 1. Phase 0 deterministic fallback when supervised host fails to start.
    const failedHost = new SupervisedRuntimeHostClient({
      journalDir: path.join(root, 'failed-journal'),
      simulateHostStartFailure: true,
    });
    hosts.push(failedHost);
    await failedHost.start();

    const fallbackAdapter = new ManagedRuntimeHostAdapter({ host: failedHost });
    const avail = fallbackAdapter.availability();
    expect(avail.available).toBe(false);
    expect(avail.mode).toBe('fallback');
    expect(avail.reason).toContain('Simulated runtime-host startup failure');
    expect(avail.summary.connected).toBe(false);
    expect(avail.summary.inProcess).toBe(false);
    expect(avail.summary.survivesServiceRestart).toBe(false);

    await expect(
      fallbackAdapter.dispatchSessionTurn({
        operationId: 'op-fallback-session-1',
        orderingScope: 'scope-fallback',
        sessionId: 'sess-fallback',
        provider: 'codex',
        cwd: workDir,
        fencingEpoch: 1,
        text: 'hello',
      }),
    ).rejects.toBeInstanceOf(RuntimeHostUnavailableError);
    // Phase 0 failure allows fallback!
    expect(fallbackAdapter.ledger.canFallback('op-fallback-session-1')).toBe(true);

    // 2. Live host cancellation + conservative disconnect reconciliation.
    const host = new SupervisedRuntimeHostClient({
      journalDir,
      backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid',
    });
    hosts.push(host);
    await host.start();
    const adapter = new ManagedRuntimeHostAdapter({ host });

    const cancelHandle = await adapter.execute({
      operationId: 'op-adapter-cancel',
      orderingScope: 'scope-adapter-cancel',
      sessionId: 'sess-cancel',
      backend: 'grok',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      cwd: workDir,
      timeoutMs: 20_000,
    });
    const stopRes = await cancelHandle.stop('user_stopped');
    expect(stopRes).toEqual({ stopped: true, executionEnded: true, resourcesReleased: true });
    const cancelResult = await cancelHandle.result;
    expect(cancelResult.resultState).toBe('cancelled');
    expect(cancelResult.executionState).toBe('execution_ended');
    expect(cancelResult.resourceState).toBe('resources_released');

    const reattachHandle = await adapter.execute({
      operationId: 'op-adapter-reattach',
      orderingScope: 'scope-adapter-reattach',
      sessionId: 'sess-reattach',
      backend: 'opencode',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', 'setTimeout(() => { console.log("REATTACH_OK"); process.exit(0); }, 300);'],
      cwd: workDir,
      timeoutMs: 10_000,
    });
    host.disconnect();
    expect(host.connected).toBe(false);
    await sleep(500);
    await host.reconnect();
    await adapter.reconcileDisconnected('op-adapter-reattach');
    const reattachRes = await reattachHandle.result;
    expect(reattachRes.resultState).toBe('succeeded');
    expect(reattachRes.executionState).toBe('execution_ended');
    expect(reattachRes.resourceState).toBe('resources_released');
    expect(reattachRes.stdout).toContain('REATTACH_OK');

    const unconfirmedHandle = await adapter.execute({
      operationId: 'op-adapter-uncertain',
      orderingScope: 'scope-adapter-uncertain',
      sessionId: 'sess-uncertain',
      backend: 'local',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      cwd: workDir,
      timeoutMs: 20_000,
    });
    host.disconnect();
    const recUncertain = await adapter.reconcileDisconnected('op-adapter-uncertain');
    expect(recUncertain.markedUncertain).toEqual(['op-adapter-uncertain']);
    const uncRes = await unconfirmedHandle.result;
    expect(uncRes.resultState).toBe('uncertain');
    expect(uncRes.executionState).toBe('uncertain');
    expect(uncRes.resourceState).toBe('release_unconfirmed');

    await host.reconnect();
    const cleanupStop = await host.stopTurn('op-adapter-uncertain', 'cleanup');
    expect(cleanupStop.stopped).toBe(true);
    expect(cleanupStop.executionEnded).toBe(true);
    expect(cleanupStop.resourcesReleased).toBe(true);

    const db = await LatticeDbClient.open(path.join(root, 'adapter-reconcile.db'));
    dbs.push(db);
    await db.enqueueOutbox({
      operationId: 'op-adapter-reattach',
      orderingScope: 'scope-adapter-reattach',
      fencingEpoch: 1,
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{}',
    });
    await db.claimNextOutbox({ leaseOwner: 'svc-prev', leaseMs: 1000, orderingScope: 'scope-adapter-reattach' });
    await db.markOutboxAcknowledged('op-adapter-reattach', { expectedFencingEpoch: 1, leaseOwner: 'svc-prev' });
    const startupReport = await adapter.reconcileOnStartup(db, { nowMs: Date.now() + 60_000 });
    expect(startupReport.adoptedCompleted).toBe(1);
    expect((await db.getOutboxOperation('op-adapter-reattach'))?.state).toBe('completed');

    const desc = host.getConnectionDescriptor()!;
    const summary = adapter.getSanitizedSummary();
    const json = JSON.stringify(summary);
    expect(json).not.toContain(desc.endpoint);
    expect(json).not.toContain(desc.authToken);
    expect(json).not.toContain('\\\\.\\pipe\\');
    expect(summary).not.toHaveProperty('pid');
    expect(summary).not.toHaveProperty('hostPid');
    expect(summary).not.toHaveProperty('pipeName');
    expect(summary).not.toHaveProperty('nativeStderrTail');
  }, 30_000);

  it('preserves strict separation between result recorded, execution ended, and resources released when handle.release() returns kept', async () => {
    const root = mkTemp('lattice-a2-release-kept-');
    const journalDir = path.join(root, 'journal');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(workDir, { recursive: true });

    const stubHost: ProcessHost = {
      async spawn(req) {
        return {
          key: req.key,
          policy: {
            kind: 'turn_managed',
            onBrokerExit: 'survive_and_reclaim',
            onServiceExit: 'terminate_tree',
            cooperativeGraceMs: 1000,
            holdChildrenAfterNormalExit: true,
            maxOutputBytes: 1024,
            allowBreakaway: true,
            brokerReplaceable: true,
          },
          identity: Promise.resolve({ pid: 9090, createdAtNs: '1000', executablePath: process.execPath }),
          exited: new Promise((resolve) => {
            setTimeout(() => resolve({ code: 0, signal: null, timedOut: false, stdout: 'RESULT_OK\n', stderr: '' }), 40);
          }),
          writeStdin() { /* noop */ },
          endStdin() { /* noop */ },
          async terminateTree() { return { result: 'ended', remaining: 0 }; },
          async release() { return 'kept'; },
        };
      },
      async inspect() { return { state: 'gone' }; },
      async terminate() { return { state: 'gone' }; },
      async terminateTree() { return { result: 'ended', remaining: 0 }; },
      async adoptMembers() { return { adopted: 0, missed: 0 }; },
      async members() { return { attached: false, members: [] }; },
      async release() { return 'kept'; },
      health() { return { backend: 'posix-pgid', ready: true }; },
      async shutdown() { /* noop */ },
    };

    const server = new RuntimeHostServer({ journalDir, processHost: stubHost });
    servers.push(server);
    await server.start();

    const sup = new SupervisedRuntimeHostClient({
      journalDir,
      attachExisting: { endpoint: server.endpoint, authToken: server.authToken },
    });
    hosts.push(sup);
    await sup.start();

    const adapter = new ManagedRuntimeHostAdapter({ host: sup });
    const handle = await adapter.execute({
      operationId: 'op-release-kept',
      orderingScope: 'scope-release-kept',
      sessionId: 'sess-kept',
      backend: 'claude',
      fencingEpoch: 1,
      executablePath: process.execPath,
      args: ['-e', '1'],
      cwd: workDir,
    });

    const result = await handle.result;
    expect(result.resultState).toBe('succeeded');
    expect(result.executionState).toBe('execution_ended');
    expect(result.resourceState).toBe('release_unconfirmed');
    expect(result.stdout).toContain('RESULT_OK');
  }, 20_000);
});
