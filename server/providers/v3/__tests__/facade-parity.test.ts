import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPONENT_KEY } from '../../../../shared/components.js';
import type { ManagedSession } from '../../../../shared/unified.js';
import { createContext } from '../../../app.js';
import type { RuntimeSpec } from '../../../agents/managed/contract.js';
import type { ProviderV3StampedAction } from '../../../agents/managed/service.js';
import { loadConfig } from '../../../config.js';
import { startStandIn, STANDIN_MODEL } from '../../../__tests__/local-standin.js';
import { RuntimeHostServer } from '../../../runtime-host/host-process.js';
import { ManagedRuntimeHostAdapter } from '../../../runtime-host/managed-adapter.js';
import { SupervisedRuntimeHostClient } from '../../../runtime-host/supervised-client.js';
import {
  PAUSE_STATE_RELATIVE_PATH,
  ProviderV3Facade,
  claudeSignal,
  codexSignal,
  registerDefaultV3Drivers,
  type ProviderCapabilities,
  type ProviderDriver,
  type ProviderSession,
  type WarmSlotHandle,
} from '../index.js';

const V3_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeCaps(overrides: Partial<ProviderCapabilities> = {}): ProviderCapabilities {
  return {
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
    confinementModes: ['read-only', 'project-restricted', 'standard-local', 'trusted'],
    ...overrides,
  };
}

describe('ProviderV3Facade parity with service.ts duties', () => {
  const tempDirs: string[] = [];
  const hosts: SupervisedRuntimeHostClient[] = [];
  const servers: RuntimeHostServer[] = [];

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
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('keeps zero electron imports across all server/providers/v3 files including facade.ts and index.ts', () => {
    const files = fs.readdirSync(V3_DIR).filter((f) => f.endsWith('.ts'));
    expect(files).toContain('facade.ts');
    expect(files).toContain('index.ts');
    for (const file of files) {
      const src = fs.readFileSync(path.join(V3_DIR, file), 'utf8');
      expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
      expect(src).not.toMatch(/\brequire\(\s*['"]electron['"]\s*\)/);
      expect(src).not.toMatch(/\bimport\(\s*['"]electron['"]\s*\)/);
    }
  });

  it('refuses retired cursor fail-closed across registerDriver, openOrResume, and migrateLegacy', async () => {
    const facade = new ProviderV3Facade({ dataDir: mkTemp('lattice-facade-cursor-') });
    const caps = makeCaps({ interactiveApprovals: false, interactiveQuestions: false, nativeTitleSync: false });
    const badDriver: ProviderDriver = {
      id: 'cursor' as unknown as 'claude',
      lifecycle: 'per-turn',
      capabilities: caps,
      async openSession() { throw new Error('unreachable'); },
    };
    expect(() => facade.registerDriver(badDriver)).toThrowError(/permanently removed/i);
    await expect(
      facade.openOrResume({
        sessionId: 'sess-cursor',
        provider: 'cursor' as unknown as 'claude',
        cwd: '/repo',
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'RETIRED_BACKEND' });

    const legacyCursor: ManagedSession = {
      id: 'sess-cursor-v1',
      key: 'managed:sess-cursor-v1',
      version: 1,
      provider: 'cursor',
      title: 'Old Cursor',
      cwd: 'C:\\Work\\Demo',
      createdBy: 'user',
      kind: 'managed',
      binding: { executor: 'owned-process', writer: 'os' },
      config: { policy: 'workspace', access: 'restricted' },
      configVersion: 1,
      connection: 'disconnected',
      execution: 'idle',
      outcome: 'unreviewed',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    };
    const mig = facade.migrateLegacy(legacyCursor);
    expect(mig.ok).toBe(false);
    if (!mig.ok) {
      expect(mig.code).toBe('RETIRED_BACKEND');
      expect(mig.legacyConversationFile).toBe('data/local-conversations/sess-cursor-v1.json');
    }
    await facade.dispose();
  });

  it.each(['failed', 'unknown', 'finished'] as const)('reopens only a released failed OpenCode transport and waits for an explicit send (%s)', async state => {
    const facade = new ProviderV3Facade({ dataDir: mkTemp('lattice-opencode-reopen-') });
    const caps = makeCaps({ interactiveApprovals: false, interactiveQuestions: false, nativeTitleSync: false });
    const opens: Array<string | undefined> = [], attempts: string[] = [];
    let closes = 0;
    const nativeId = 'ses_reopen0123456789ABCD';
    facade.registerDriver({
      id: 'opencode', lifecycle: 'persistent', capabilities: caps,
      async openSession(spec): Promise<ProviderSession> {
        opens.push(spec.nativeId);
        return {
          sessionId: spec.sessionId, provider: 'opencode', nativeId, capabilities: caps,
          lifecycle: 'persistent', visibility: spec.visibility,
          async dispatchTurn(input) {
            attempts.push(input.operationId);
            return {
              operationId: input.operationId, state: attempts.length === 1 ? state : 'finished',
              executionEnded: state !== 'unknown',
              resourceState: state === 'unknown' ? 'release_unconfirmed' : 'resources_released',
            };
          },
          async cancelTurn() { return { cancelled: false, cooperative: true, executionEnded: false, resourcesReleased: false }; },
          async close() { closes++; },
        };
      },
    });
    const sessionId = 'opencode-reopen';
    const spec = { sessionId, provider: 'opencode', cwd: '/repo', visibility: 'durable', confinement: 'standard-local' } as const;
    const send = (operationId: string) => facade.sendTurn({ operationId, orderingScope: sessionId, sessionId, fencingEpoch: 1, text: 'try once' });
    try {
      await facade.openOrResume(spec);
      expect((await send('initial')).result.state).toBe(state);
      expect(closes).toBe(state === 'failed' ? 1 : 0);
      expect((await facade.openOrResume(spec)).nativeId).toBe(nativeId);
      expect(opens).toEqual(state === 'failed' ? [undefined, nativeId] : [undefined]);
      expect(attempts).toEqual(['initial']);
      if (state === 'failed') {
        expect((await send('explicit')).result.state).toBe('finished');
        expect(attempts).toEqual(['initial', 'explicit']);
      }
    } finally { await facade.dispose(); }
  });

  it('enforces SendLedger Phase 0/Phase 1 non-duplication, conservative unknown recovery, and startup reconciliation', async () => {
    const facade = new ProviderV3Facade({ dataDir: mkTemp('lattice-facade-ledger-') });
    const caps = makeCaps({ interactiveApprovals: false, interactiveQuestions: false, nativeTitleSync: false });
    let dispatchCount = 0;

    facade.registerDriver({
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: caps,
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          lifecycle: 'persistent',
          visibility: spec.visibility,
          capabilities: caps,
          async dispatchTurn(input, sink) {
            dispatchCount += 1;
            sink.identified?.('native-claude-1', { hostTools: input.hostToolNames });
            if (input.text === 'drop-mid-turn') {
              sink.acknowledged?.(`turn-${input.operationId}`);
              throw Object.assign(new Error('pipe disconnected mid-turn'), { code: 'DISCONNECTED' });
            }
            sink.acknowledged?.(`turn-${input.operationId}`);
            sink.emit({ kind: 'text', text: `reply:${input.text}` });
            return {
              operationId: input.operationId,
              state: 'finished',
              nativeTurnId: `turn-${input.operationId}`,
              text: `reply:${input.text}`,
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
    });

    await facade.openOrResume({
      sessionId: 'sess-ledger',
      provider: 'claude',
      cwd: '/repo',
      visibility: 'durable',
      confinement: 'project-restricted',
    });

    // Turn 1: Phase 1 transport drop settles conservatively as `unknown`, NEVER auto-resends.
    await expect(
      facade.sendTurn({
        operationId: 'op-drop-1',
        orderingScope: 'scope-ledger',
        sessionId: 'sess-ledger',
        fencingEpoch: 1,
        text: 'drop-mid-turn',
      }),
    ).rejects.toThrowError(/pipe disconnected/i);

    expect(dispatchCount).toBe(1);
    expect(facade.core.ledger.get('op-drop-1')?.status).toBe('unknown');
    expect(facade.core.ledger.canFallback('op-drop-1')).toBe(false);
    expect(() => facade.core.ledger.assertFallbackAllowed('op-drop-1')).toThrowError(/FORBIDDEN/i);
    expect(facade.getSanitizedStatus().unknownTurnCount).toBe(1);

    // Subsequent send is blocked until unknown turn is explicitly resolved!
    await expect(
      facade.sendTurn({
        operationId: 'op-blocked-2',
        orderingScope: 'scope-ledger',
        sessionId: 'sess-ledger',
        fencingEpoch: 2,
        text: 'should be blocked',
      }),
    ).rejects.toMatchObject({ code: 'UNRESOLVED_UNKNOWN_TURN' });
    expect(dispatchCount).toBe(1);

    // Explicit user resolution unblocks future turns.
    facade.resolveUnknownTurn('op-drop-1', {
      source: 'user',
      verdict: 'Verified not applied on provider',
      finalStatus: 'failed',
    });
    expect(facade.getSanitizedStatus().unknownTurnCount).toBe(0);

    const okTurn = await facade.sendTurn({
      operationId: 'op-ok-3',
      orderingScope: 'scope-ledger',
      sessionId: 'sess-ledger',
      fencingEpoch: 2,
      text: 'proceed cleanly',
    });
    expect(okTurn.result.state).toBe('finished');
    expect(okTurn.result.text).toBe('reply:proceed cleanly');
    expect(dispatchCount).toBe(2);

    // Startup reconciliation: Phase 0 intent + `not_received` -> retryable; Phase 1 `submission_begun` + unreachable -> `unknown` without auto-resend.
    facade.core.ledger.recordIntent({
      operationId: 'op-boot-p0',
      orderingScope: 'scope-boot-0',
      sessionId: 'sess-ledger',
      provider: 'claude',
      fencingEpoch: 1,
      text: 'unsent p0',
    });
    facade.core.ledger.recordIntent({
      operationId: 'op-boot-p1',
      orderingScope: 'scope-boot-1',
      sessionId: 'sess-ledger',
      provider: 'claude',
      fencingEpoch: 1,
      text: 'inflight p1',
    });
    facade.core.ledger.beginSubmission('op-boot-p1', 'gen-boot-1');

    const report = await facade.reconcileStartup({
      'op-boot-p0': { status: 'not_received' },
      'op-boot-p1': { status: 'unreachable', error: 'host restarted' },
    });
    expect(report.retryablePhase0Ids).toEqual(['op-boot-p0']);
    expect(report.unknownCount).toBe(1);
    const p1Decision = report.decisions.find((d) => d.operationId === 'op-boot-p1');
    expect(p1Decision?.action).toBe('marked_unknown');
    expect(p1Decision?.autoResendAllowed).toBe(false);

    await facade.dispose();
  });

  it('routes through ManagedRuntimeHostAdapter in-host with Phase 0 fallback and Phase 1 non-duplication', async () => {
    const root = mkTemp('lattice-facade-host-');
    const journalDir = path.join(root, 'journal');
    const workDir = path.join(root, 'workspace');
    fs.mkdirSync(workDir, { recursive: true });

    const hostCaps = makeCaps({ interactiveApprovals: true, interactiveQuestions: true, nativeTitleSync: true });
    const hostDriver: ProviderDriver = {
      id: 'codex',
      lifecycle: 'pooled',
      capabilities: hostCaps,
      async respondControl() { return { accepted: true, state: 'resolved' }; },
      async renameTitle(_sid, title) { return { synced: true, title }; },
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'codex',
          lifecycle: 'pooled',
          visibility: spec.visibility,
          nativeId: spec.nativeId ?? `thr_${spec.sessionId}`,
          capabilities: hostCaps,
          async renameTitle(title) { return { synced: true, title }; },
          async respondControl() { return { accepted: true, state: 'resolved' }; },
          async dispatchTurn(input, sink) {
            sink.acknowledged?.(`turn-${input.operationId}`);
            sink.emit({ kind: 'text', text: `INHOST:${input.text}` });
            return {
              operationId: input.operationId,
              state: 'finished',
              nativeTurnId: `turn-${input.operationId}`,
              text: `INHOST:${input.text}`,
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

    const server = new RuntimeHostServer({
      journalDir,
      drivers: [hostDriver],
      processHostOptions: { backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid' },
    });
    servers.push(server);
    await server.start();

    const client = new SupervisedRuntimeHostClient({
      journalDir,
      attachExisting: { endpoint: server.endpoint, authToken: server.authToken },
    });
    hosts.push(client);
    await client.start();

    const adapter = new ManagedRuntimeHostAdapter({ host: client, dataDir: root, allowedRoots: [workDir] });
    // Option B (Sweep 2 Fault 7): runtime-host routing is NEVER auto-preferred; explicit `preferRuntimeHost: true` opts in for host-path tests.
    const facade = new ProviderV3Facade({ dataDir: path.join(root, 'facade'), runtimeHostAdapter: adapter, preferRuntimeHost: true });

    const opened = await facade.openOrResume({
      sessionId: 'sess-inhost-1',
      provider: 'codex',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      title: 'Builder — Lattice Aspect',
    });
    expect(opened.route).toBe('runtime-host');
    expect(opened.nativeId).toBe('thr_sess-inhost-1');

    const res = await facade.sendTurn({
      operationId: 'op-inhost-1',
      orderingScope: 'scope-inhost-1',
      sessionId: 'sess-inhost-1',
      fencingEpoch: 1,
      text: 'hello host',
    });
    expect(res.route).toBe('runtime-host');
    expect(res.result.state).toBe('finished');
    expect(res.result.text).toBe('INHOST:hello host');

    const renamed = await facade.renameConversation('sess-inhost-1', 'Renamed In-Host');
    expect(renamed).toEqual({ synced: true, title: 'Renamed In-Host' });
    expect(facade.getDescriptor('sess-inhost-1')?.title).toBe('Renamed In-Host');

    // Phase 0 fallback: when host is unavailable BEFORE submission, facade falls back to local registered driver.
    const failedClient = new SupervisedRuntimeHostClient({
      journalDir: path.join(root, 'failed-journal'),
      simulateHostStartFailure: true,
    });
    hosts.push(failedClient);
    await failedClient.start();
    const failedAdapter = new ManagedRuntimeHostAdapter({ host: failedClient, dataDir: path.join(root, 'failed-adapter'), allowedRoots: [workDir] });
    const fallbackFacade = new ProviderV3Facade({
      dataDir: path.join(root, 'fallback-facade'),
      runtimeHostAdapter: failedAdapter,
      preferRuntimeHost: true,
      allowPhase0LocalFallback: true,
    });
    fallbackFacade.registerDriver(hostDriver);
    const localOpened = await fallbackFacade.openOrResume({
      sessionId: 'sess-p0-fallback',
      provider: 'codex',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    expect(localOpened.route).toBe('local-driver');
    const localRes = await fallbackFacade.sendTurn({
      operationId: 'op-p0-fallback-1',
      orderingScope: 'scope-p0-fb',
      sessionId: 'sess-p0-fallback',
      fencingEpoch: 1,
      text: 'phase0 fallback ok',
    });
    expect(localRes.route).toBe('local-driver');
    expect(localRes.result.state).toBe('finished');

    await fallbackFacade.dispose();
    await facade.dispose();
  }, 20_000);

  it('enforces IdentityRules, releaseEmpty, accountIdentity metadata-only rule, and WarmStartPool without thread/start', async () => {
    const facade = new ProviderV3Facade({ dataDir: mkTemp('lattice-facade-id-') });
    const caps = makeCaps({ interactiveApprovals: false, interactiveQuestions: false, nativeTitleSync: false });
    let prewarmCount = 0;

    facade.registerDriver({
      id: 'codex',
      lifecycle: 'pooled',
      capabilities: caps,
      async prewarm(spec): Promise<WarmSlotHandle> {
        prewarmCount += 1;
        return {
          slotId: `warm-${prewarmCount}`,
          provider: 'codex',
          cwd: spec.cwd,
          confinement: spec.confinement,
          ...(spec.accountIdentity ? { accountIdentity: spec.accountIdentity } : {}),
          threadStarted: false,
          createdAt: new Date().toISOString(),
          async dispose() { /* noop */ },
        };
      },
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'codex',
          lifecycle: 'pooled',
          visibility: spec.visibility,
          ...(spec.accountIdentity ? { accountIdentity: spec.accountIdentity } : {}),
          nativeId: spec.nativeId,
          capabilities: caps,
          async dispatchTurn(input, sink) {
            sink.identified?.('thr_committed', { hostTools: input.hostToolNames });
            sink.acknowledged?.(`t-${input.operationId}`);
            return {
              operationId: input.operationId,
              state: 'finished',
              text: 'ok',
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
    });

    // Requirement #6: accountIdentity rejects path/home injection (no second CODEX_HOME / CLAUDE_CONFIG_DIR).
    await expect(
      facade.openOrResume({
        sessionId: 'sess-bad-acct',
        provider: 'codex',
        cwd: '/repo',
        visibility: 'durable',
        confinement: 'project-restricted',
        accountIdentity: 'C:\\Users\\you\\CODEX_HOME',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ACCOUNT_IDENTITY' });

    // Pre-warm slot (never calls thread/start) is adopted cleanly by matching accountIdentity.
    const slot = await facade.prewarmSlot({
      provider: 'codex',
      cwd: '/repo',
      confinement: 'project-restricted',
      accountIdentity: 'acct-primary',
    });
    expect(slot?.threadStarted).toBe(false);
    expect(facade.core.warmPool.size).toBe(1);

    const handle = await facade.openOrResume({
      sessionId: 'sess-warm-adopt',
      provider: 'codex',
      cwd: '/repo',
      visibility: 'durable',
      confinement: 'project-restricted',
      accountIdentity: 'acct-primary',
    });
    expect(handle.adoptedWarmSlotId).toBe('warm-1');
    expect(facade.core.warmPool.size).toBe(0);

    // Before any acknowledged/unknown turn, releaseEmpty succeeds.
    facade.core.identity.bindNativeId('sess-warm-adopt', 'thr_empty_1', { hostTools: ['vault_read'] });
    expect(facade.releaseEmptyIdentity('sess-warm-adopt', 'thr_empty_1')).toBe(true);
    expect(facade.core.identity.get('sess-warm-adopt').abandonedNativeIds).toEqual(['thr_empty_1']);

    // Once a turn commits, releaseEmpty is refused and hostTools are preserved across resume.
    await facade.sendTurn({
      operationId: 'op-commit-id',
      orderingScope: 'scope-id',
      sessionId: 'sess-warm-adopt',
      fencingEpoch: 1,
      text: 'commit turn',
      hostToolNames: ['vault_read', 'issues_read'],
    });
    expect(facade.releaseEmptyIdentity('sess-warm-adopt', 'thr_committed')).toBe(false);
    expect(facade.core.identity.get('sess-warm-adopt').hostTools).toEqual(['vault_read', 'issues_read']);

    // Re-opening preserves hostTools even when omitted on resume.
    await facade.closeSession('sess-warm-adopt');
    const resumed = await facade.openOrResume({
      sessionId: 'sess-warm-adopt',
      provider: 'codex',
      cwd: '/repo',
      visibility: 'durable',
      confinement: 'project-restricted',
      accountIdentity: 'acct-primary',
    });
    expect(resumed.nativeId).toBe('thr_committed');
    expect(resumed.descriptor.binding.hostTools).toEqual(['vault_read', 'issues_read']);

    await facade.dispose();
  });

  it('enforces zero-timeout approval/question cards, Watcher outside-source exclusion, and diagnostic/key scrubbing', async () => {
    const facade = new ProviderV3Facade({
      dataDir: mkTemp('lattice-facade-cards-'),
      secretValues: () => ['SUPER_SECRET_BRIDGE_KEY_999'],
    });
    const caps = makeCaps();
    const observedTools: string[][] = [];

    facade.registerDriver({
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: caps,
      async respondControl() { return { accepted: true, state: 'resolved' }; },
      async renameTitle(_sid, title) { return { synced: true, title }; },
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          lifecycle: 'persistent',
          visibility: spec.visibility,
          capabilities: caps,
          async respondControl() { return { accepted: true, state: 'resolved' }; },
          async renameTitle(title) { return { synced: true, title }; },
          async dispatchTurn(input, sink) {
            observedTools.push([...(input.hostToolNames ?? [])]);
            sink.acknowledged?.(`t-${input.operationId}`);

            // Emit diagnostic containing secret + raw pipe path -> must be redacted!
            sink.emit({
              kind: 'diagnostic',
              text: 'Token SUPER_SECRET_BRIDGE_KEY_999 failed on \\\\.\\pipe\\lattice-secret-123',
            });

            // Emit card with untrusted synthetic keys -> must be stripped!
            sink.emit({
              kind: 'card',
              cardId: 'card-plan-1',
              cardType: 'plan',
              rev: 1,
              state: 'open',
              title: 'Plan card',
              body: { summary: 'safe', aosMessageComplete: true, [COMPONENT_KEY]: { forged: true } },
            });

            if (input.text === 'watcher-question-attempt') {
              // Attempt invoking excluded show_question on Watcher outside source -> must fail closed!
              const toolRes = await sink.invokeHostTool!({
                callId: 'c-q-1',
                toolName: 'show_question',
                input: { q: 'Should I ask?' },
              });
              // Attempt emitting a question card -> must be suppressed!
              sink.emit({
                kind: 'card',
                cardId: 'card-q-blocked',
                cardType: 'question',
                rev: 1,
                state: 'open',
                title: 'Blocked Watcher question',
              });
              return {
                operationId: input.operationId,
                state: 'finished',
                text: `toolSuccess=${String(toolRes.success)}`,
                executionEnded: true,
                resourceState: 'resources_released',
              };
            }

            // Approval card with NO app-imposed timeout.
            let answeredDecision = '';
            await new Promise<void>((resolve) => {
              const control = {
                requestId: 'apr-long-wait',
                sessionId: spec.sessionId,
                operationId: input.operationId,
                kind: 'approval',
                title: 'Approve build',
                detail: 'npm run build',
                scope: 'workspace',
                decisions: ['allow-once', 'deny'],
                createdAt: '2025-01-01T00:00:00.000Z',
              } as const;
              sink.requestControl!(
                control,
                async (resp) => {
                  answeredDecision = resp.decision;
                  resolve();
                  return { accepted: true, state: 'resolved' };
                },
              );
              sink.requestControl!({ ...control, title: 'Duplicate' }, async () => {
                throw new Error('A duplicate must never replace or consume the first callback.');
              });
            });

            return {
              operationId: input.operationId,
              state: 'finished',
              text: `approved=${answeredDecision}`,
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
    });

    await facade.openOrResume({
      sessionId: 'sess-cards',
      provider: 'claude',
      cwd: '/repo',
      visibility: 'durable',
      confinement: 'project-restricted',
    });

    // 1. Watcher outside source strips `show_question`, blocks invokeHostTool, and drops question cards.
    const watcherTurn = await facade.sendTurn({
      operationId: 'op-watcher-1',
      orderingScope: 'scope-cards',
      sessionId: 'sess-cards',
      fencingEpoch: 1,
      text: 'watcher-question-attempt',
      source: 'watcher-webhook',
      hostToolNames: ['vault_read', 'show_question'],
      hostToolHandler: async (call) => ({ callId: call.callId, success: true, text: 'should-not-run' }),
    });
    expect(watcherTurn.excludedHostTools).toEqual(['show_question']);
    expect(observedTools[0]).toEqual(['vault_read']);
    expect(watcherTurn.result.text).toBe('toolSuccess=false');
    expect(facade.listCards('sess-cards').some((c) => c.cardId === 'card-q-blocked')).toBe(false);

    // Diagnostic secret + pipe path scrubbed; synthetic keys stripped from card body.
    const diag = watcherTurn.events.find((e) => e.kind === 'diagnostic');
    expect(diag && diag.kind === 'diagnostic' ? diag.text : '').not.toContain('SUPER_SECRET_BRIDGE_KEY_999');
    expect(diag && diag.kind === 'diagnostic' ? diag.text : '').not.toContain('\\\\.\\pipe\\');
    const planCard = facade.listCards('sess-cards').find((c) => c.cardId === 'card-plan-1');
    expect(planCard?.body).toEqual({ summary: 'safe' });

    // 2. Normal user turn keeps `show_question` and holds pending approval with ZERO timeout until answered.
    let seenControlId = '';
    const turnPromise = facade.sendTurn({
      operationId: 'op-approval-1',
      orderingScope: 'scope-cards',
      sessionId: 'sess-cards',
      fencingEpoch: 2,
      text: 'needs approval',
      source: 'user',
      hostToolNames: ['vault_read', 'show_question'],
      onControlRequest: (req) => { seenControlId = req.requestId; },
    });

    await vi.waitFor(() => expect(seenControlId).toBe('apr-long-wait'));
    expect(facade.listPendingControls('sess-cards')).toHaveLength(1);
    const ans = await facade.answerControl({ sessionId: 'sess-cards', operationId: 'op-approval-1', requestId: 'apr-long-wait', decision: 'allow-once' });
    expect(ans.accepted).toBe(true);
    const finished = await turnPromise;
    expect(finished.result.text).toBe('approved=allow-once');
    expect(finished.events).toContainEqual(expect.objectContaining({ kind: 'diagnostic', text: expect.stringContaining('already pending') }));
    expect(finished.events.filter((evt) => evt.kind === 'control_request')).toHaveLength(1);
    expect(observedTools[1]).toEqual(['vault_read', 'show_question']);

    await facade.dispose();
  });

  it('supports pause/drain, per-chat cooperative cancel without killing siblings, Carry On TurnSignal, and lossless v1 migration', async () => {
    const facade = new ProviderV3Facade({ dataDir: mkTemp('lattice-facade-pause-') });
    const caps = makeCaps({ interactiveApprovals: false, interactiveQuestions: false, nativeTitleSync: false });
    const releaseMap = new Map<string, (val: string) => void>();

    facade.registerDriver({
      id: 'codex',
      lifecycle: 'pooled',
      capabilities: caps,
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'codex',
          lifecycle: 'pooled',
          visibility: spec.visibility,
          capabilities: caps,
          async dispatchTurn(input) {
            if (input.text === 'rate-limit') {
              const sig = claudeSignal(
                { subtype: 'error_during_execution', is_error: true, api_error_status: 429 },
                { error: 'rate_limit', text: 'Rate limit exceeded' },
                { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1765000000 },
              );
              const codexCtx = codexSignal({ message: 'Context window exceeded', codexErrorInfo: 'contextWindowExceeded' }, undefined);
              return {
                operationId: input.operationId,
                state: 'failed',
                error: 'Context window exceeded',
                signal: input.metadata?.useClaudeSig ? sig : codexCtx,
                executionEnded: true,
                resourceState: 'resources_released',
              };
            }
            const outcome = await new Promise<string>((resolve) => {
              releaseMap.set(input.operationId, resolve);
            });
            return {
              operationId: input.operationId,
              state: outcome === 'cancelled' ? 'interrupted' : 'finished',
              text: outcome,
              executionEnded: true,
              resourceState: 'resources_released',
            };
          },
          async cancelTurn(operationId, opts) {
            releaseMap.get(operationId)?.('cancelled');
            releaseMap.delete(operationId);
            return {
              cancelled: true,
              cooperative: opts?.cooperative ?? true,
              executionEnded: true,
              resourcesReleased: true,
            };
          },
          async close() { /* noop */ },
        };
      },
    });

    await facade.openOrResume({ sessionId: 'chat-a', provider: 'codex', cwd: '/repo', visibility: 'durable', confinement: 'project-restricted' });
    await facade.openOrResume({ sessionId: 'chat-b', provider: 'codex', cwd: '/repo', visibility: 'durable', confinement: 'project-restricted' });

    // Start two concurrent turns on sibling sessions sharing the pooled driver.
    const turnA = facade.sendTurn({ operationId: 'op-a', orderingScope: 's-a', sessionId: 'chat-a', fencingEpoch: 1, text: 'work-a' });
    const turnB = facade.sendTurn({ operationId: 'op-b', orderingScope: 's-b', sessionId: 'chat-b', fencingEpoch: 1, text: 'work-b' });
    await vi.waitFor(() => expect(releaseMap.size).toBe(2));

    // Pause holds new sends in FIFO queue (v1 PauseGate semantics — does NOT throw PAUSED!) and dispatches on resume.
    facade.pause('Maintenance hold');
    const heldPromise1 = facade.sendTurn({ operationId: 'op-paused-1', orderingScope: 's-c', sessionId: 'chat-a', fencingEpoch: 2, text: 'held-first' });
    const heldPromise2 = facade.sendTurn({ operationId: 'op-paused-2', orderingScope: 's-c', sessionId: 'chat-a', fencingEpoch: 3, text: 'held-second' });
    expect(facade.listHeldTurns('chat-a').map((h) => h.operationId)).toEqual(['op-paused-1', 'op-paused-2']);
    expect(releaseMap.has('op-paused-1')).toBe(false);

    // Cooperative cancel on chat-a stops ONLY chat-a; sibling chat-b continues undisturbed!
    const cancelRes = await facade.cancelTurn('op-a', { cooperative: true, reason: 'Stop chat A' });
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.cooperative).toBe(true);
    expect((await turnA).result.state).toBe('interrupted');
    expect(releaseMap.has('op-b')).toBe(true);

    // Drain waits until chat-b completes.
    let drained = false;
    const drainPromise = facade.drain('Wait for chat B').then(() => { drained = true; });
    expect(drained).toBe(false);
    releaseMap.get('op-b')?.('done-b');
    expect((await turnB).result.text).toBe('done-b');
    await drainPromise;
    expect(drained).toBe(true);

    // Resuming automatically dispatches held messages in strict FIFO order!
    const dispatchedOrder: string[] = [];
    const resumeDone = facade.resume();
    await vi.waitFor(() => expect(releaseMap.has('op-paused-1')).toBe(true));
    expect(releaseMap.has('op-paused-2')).toBe(false);
    dispatchedOrder.push('op-paused-1');
    releaseMap.get('op-paused-1')?.('done-held-1');
    expect((await heldPromise1).result.text).toBe('done-held-1');

    await vi.waitFor(() => expect(releaseMap.has('op-paused-2')).toBe(true));
    dispatchedOrder.push('op-paused-2');
    releaseMap.get('op-paused-2')?.('done-held-2');
    expect((await heldPromise2).result.text).toBe('done-held-2');
    await resumeDone;
    expect(dispatchedOrder).toEqual(['op-paused-1', 'op-paused-2']);
    expect(facade.listHeldTurns()).toHaveLength(0);

    // Carry On TurnSignal recognition + limitOf cleared on newer send + bounded carryOnHistory (10).
    const limitEvents: string[] = [];
    facade.core.carryOn.onLimit((evt) => limitEvents.push(`${evt.sessionId}:${evt.finding.kind}`));
    const limTurn = await facade.sendTurn({
      operationId: 'op-lim',
      orderingScope: 's-a',
      sessionId: 'chat-a',
      fencingEpoch: 3,
      text: 'rate-limit',
    });
    expect(limTurn.limitFinding?.kind).toBe('context');
    expect(facade.limitOf('chat-a')?.kind).toBe('context');
    expect(limitEvents).toEqual(['chat-a:context']);

    for (let i = 0; i < 12; i += 1) {
      facade.recordCarryOn(`act-${i}`, {
        at: new Date().toISOString(),
        toSessionId: `sess-next-${i}`,
        toRuntime: 'claude',
        toTitle: `Carry On ${i}`,
        kind: 'context',
      });
    }
    expect(facade.carryOnHistory()).toHaveLength(10);
    expect(facade.carryOnHistory()[0]?.actionId).toBe('act-2');

    // Lossless v1 ManagedSession migration without mutating v1 JSON.
    const v1Session: ManagedSession = {
      id: 'sess-v1-keep',
      key: 'managed:sess-v1-keep',
      version: 1,
      provider: 'codex',
      title: 'Legacy V1 Session',
      projectId: 'proj-1',
      cwd: 'C:\\Work\\Demo',
      createdBy: 'user',
      kind: 'managed',
      binding: {
        nativeId: 'thr_v1_preserved',
        executor: 'owned-process',
        writer: 'os',
        hostTools: ['vault_read'],
      },
      config: { model: 'gpt-5', policy: 'workspace', access: 'restricted' },
      configVersion: 2,
      connection: 'disconnected',
      execution: 'idle',
      outcome: 'unreviewed',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-15T00:00:00.000Z',
    };
    const v1Before = JSON.stringify(v1Session);
    const migrated = facade.migrateLegacy(v1Session, { accountIdentity: 'acct-owner' });
    expect(migrated.ok).toBe(true);
    expect(JSON.stringify(v1Session)).toBe(v1Before);
    expect(facade.core.identity.get('sess-v1-keep').nativeId).toBe('thr_v1_preserved');
    expect(facade.core.identity.get('sess-v1-keep').hostTools).toEqual(['vault_read']);

    await facade.dispose();
  });

  it('leaves ManagedSessions 100% unchanged when LATTICE_NATIVE_PROVIDER_V3 is OFF (default)', () => {
    const dataDir = mkTemp('lattice-facade-default-off-');
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault') });
    const ctx = createContext(config, { seedReal: false, discoverVault: false });

    expect(ctx.nativeHosts?.flags.providerV3).toBe(false);
    expect(ctx.nativeHosts?.providerV3).toBeUndefined();
    expect(ctx.agents.managed?.providerV3).toBeUndefined();
    expect(ctx.nativeHosts?.status().providerV3).toEqual({
      enabled: false,
      active: false,
      routing: 'off',
      registeredDrivers: [],
      activeSessionCount: 0,
      unknownTurnCount: 0,
    });
  });

  it('registers all 6 default v3 providers (including local:strata, local:hermes, and antigravity persistent + per-turn fallback) cleanly while refusing cursor and keeping status sanitized', async () => {
    const dataDir = mkTemp('lattice-default-v3-drivers-');
    const workDir = path.join(dataDir, 'workspace');
    fs.mkdirSync(workDir, { recursive: true });

    const facade = new ProviderV3Facade({ dataDir });
    // registerDefaultV3Drivers MUST refuse missing/blank dataDir (never defaults to os.tmpdir()).
    expect(() => registerDefaultV3Drivers(facade, { dataDir: '' })).toThrowError(/explicit non-empty options\.dataDir/i);

    const registered = registerDefaultV3Drivers(facade, {
      dataDir,
      antigravityPerTurn: { verifyRestrictedRules: () => ({ ok: true }) },
    });

    const expectedKeys = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local-strata', 'local-hermes'];
    expect(registered.keys).toEqual(expectedKeys);
    expect(facade.listDrivers()).toHaveLength(expectedKeys.length);

    // Every registered driver has zero unimplemented optional capabilities and matches expected lifecycles.
    expect(facade.core.registry.require('claude').lifecycle).toBe('persistent');
    expect(facade.core.registry.require('codex').lifecycle).toBe('pooled');
    expect(facade.core.registry.require('antigravity').lifecycle).toBe('persistent');
    expect(facade.core.registry.require('grok').lifecycle).toBe('persistent');
    expect(facade.core.registry.require('opencode').lifecycle).toBe('persistent');
    expect(facade.core.registry.require('local', 'strata').lifecycle).toBe('persistent');
    expect(facade.core.registry.require('local', 'hermes').lifecycle).toBe('persistent');

    // Antigravity persistent ACP driver falls back in Phase 0 to first-class per-turn driver for Project Restricted / unverified ACP.
    const agyFallback = await facade.openOrResume({
      sessionId: 'sess-agy-default-fallback',
      provider: 'antigravity',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    expect(agyFallback.route).toBe('local-driver');
    expect(agyFallback.lifecycle).toBe('per-turn');
    expect(agyFallback.capabilities.cooperativeStop).toBe(false);
    expect(agyFallback.capabilities.attachments).toBe(false);

    // Standalone per-turn Antigravity registration mode also validates cleanly.
    const perTurnFacade = new ProviderV3Facade({ dataDir: mkTemp('lattice-default-v3-perturn-') });
    const perTurnReg = registerDefaultV3Drivers(perTurnFacade, {
      dataDir,
      antigravityMode: 'per-turn',
      antigravityPerTurn: { verifyRestrictedRules: () => ({ ok: true }) },
    });
    expect(perTurnReg.keys).toEqual(expectedKeys);
    expect(perTurnFacade.core.registry.require('antigravity').lifecycle).toBe('per-turn');

    // Retired cursor remains refused fail-closed even with all default drivers registered.
    expect(() => facade.core.registry.require('cursor' as unknown as 'claude')).toThrowError(/permanently removed/i);
    await expect(
      facade.openOrResume({
        sessionId: 'sess-cursor-refused',
        provider: 'cursor' as unknown as 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'RETIRED_BACKEND' });

    // Sanitized status MUST stay `standby-v3-facade` (`active: false`) until bound to ManagedSessions!
    const unboundStatus = facade.getSanitizedStatus();
    expect(unboundStatus).toEqual({
      enabled: true,
      active: false,
      routing: 'standby-v3-facade',
      registeredDrivers: expectedKeys,
      activeSessionCount: 1,
      unknownTurnCount: 0,
    });

    // Once explicitly bound to ManagedSessions BEFORE any turn routes, status truthfully reports `ready-v3-facade` (`active: false`).
    facade.markBoundToManagedSessions(true);
    const status = facade.getSanitizedStatus();
    expect(status).toEqual({
      enabled: true,
      active: false,
      routing: 'ready-v3-facade',
      registeredDrivers: expectedKeys,
      activeSessionCount: 1,
      unknownTurnCount: 0,
    });
    const statusJson = JSON.stringify(status);
    expect(statusJson).not.toMatch(/pid|pipe|token|stderr|secret|pageKey/i);

    await perTurnFacade.dispose();
    await facade.dispose();
  });

  it('settles ANY post-write failure as unknown (executionEnded: false, autoResend: false) and NEVER failed', async () => {
    const dataDir = mkTemp('lattice-postwrite-unknown-');
    const facade = new ProviderV3Facade({ dataDir });
    const caps = makeCaps({ interactiveApprovals: false, interactiveQuestions: false, nativeTitleSync: false });

    // Local driver throws an arbitrary non-DISCONNECTED error AFTER Phase 1 submission began.
    facade.registerDriver({
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: caps,
      async openSession(spec): Promise<ProviderSession> {
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          lifecycle: 'persistent',
          visibility: spec.visibility,
          capabilities: caps,
          async dispatchTurn() {
            throw Object.assign(new Error('unexpected protocol parse error after bytes written'), { code: 'PROTOCOL_CORRUPT' });
          },
          async cancelTurn() {
            return { cancelled: false, cooperative: true, executionEnded: false, resourcesReleased: false };
          },
          async close() { /* noop */ },
        };
      },
    });

    await facade.openOrResume({
      sessionId: 'sess-postwrite',
      provider: 'claude',
      cwd: dataDir,
      visibility: 'durable',
      confinement: 'project-restricted',
    });

    await expect(
      facade.sendTurn({
        operationId: 'op-postwrite-local',
        orderingScope: 'scope-pw',
        sessionId: 'sess-postwrite',
        fencingEpoch: 1,
        text: 'bytes already written',
      }),
    ).rejects.toThrowError(/unexpected protocol parse error/i);

    const entry = facade.core.ledger.get('op-postwrite-local');
    expect(entry?.status).toBe('unknown');
    expect(entry?.executionEnded).toBe(false);
    expect(entry?.autoResend).toBe(false);
    expect(entry?.resourceState).toBe('release_unconfirmed');

    // Runtime-host route throwing a generic post-write error MUST ALSO settle as `unknown` (NEVER `failed`)!
    const fakeHostAdapter = {
      ledger: new ProviderV3Facade({ dataDir: mkTemp('lattice-pw-other-') }).core.ledger,
      availability: () => ({
        available: true as const,
        mode: 'live-out-of-process-host' as const,
        summary: { connected: true, inProcess: false, survivesServiceRestart: false, activeTurnCount: 0, uncertainCount: 0, quarantinedScopeCount: 0 },
      }),
      openSession: async (input: { sessionId: string; provider: 'codex'; visibility: 'durable' }) => ({
        sessionId: input.sessionId,
        provider: input.provider,
        lifecycle: 'pooled' as const,
        visibility: input.visibility,
        capabilities: caps,
        open: true,
      }),
      dispatchSessionTurn: async () => {
        throw Object.assign(new Error('stream broken after write'), { code: 'EPIPE' });
      },
    };
    const hostFacade = new ProviderV3Facade({
      dataDir: mkTemp('lattice-pw-host-'),
      runtimeHostAdapter: fakeHostAdapter as unknown as ManagedRuntimeHostAdapter,
      preferRuntimeHost: true,
    });
    await hostFacade.openOrResume({
      sessionId: 'sess-pw-host',
      provider: 'codex',
      cwd: dataDir,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    await expect(
      hostFacade.sendTurn({
        operationId: 'op-postwrite-host',
        orderingScope: 'scope-pw-host',
        sessionId: 'sess-pw-host',
        fencingEpoch: 1,
        text: 'host post-write throw',
      }),
    ).rejects.toThrowError(/stream broken after write/i);

    const hostEntry = hostFacade.core.ledger.get('op-postwrite-host');
    expect(hostEntry?.status).toBe('unknown');
    expect(hostEntry?.executionEnded).toBe(false);
    expect(hostEntry?.autoResend).toBe(false);
    expect(hostEntry?.resourceState).toBe('release_unconfirmed');

    await hostFacade.dispose();
    await facade.dispose();
  });

  it('LIVE JOIN: ManagedSessions routes turns, approvals, cancels, rename, and real stand-in Local Strata through ProviderV3Facade with routing proof', async () => {
    const root = mkTemp('lattice-live-join-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // Start real loopback Local · Strata stand-in HTTP server so we also prove a real V3 driver end-to-end!
    const standIn = await startStandIn('LIVE_V3_STRATA_REPLY');
    try {
      const config = loadConfig({
        repoRoot: root,
        dataDir,
        vaultPath: path.join(root, 'missing-vault'),
        roots: [root],
        providers: { allowManagedSessions: true },
        local: { strataUrl: standIn.url, keyEnv: 'AOS_TEST_NO_KEY', configured: true },
      });
      const ctx = createContext(config, {
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { providerV3: true },
      });

      const managed = ctx.agents.managed!;
      const facade = ctx.nativeHosts!.providerV3!;
      expect(managed.providerV3).toBe(facade);
      // Fault 11: BEFORE any turn routes through V3, status MUST report `ready-v3-facade` (`active: false`), NEVER `live-v3-facade`!
      expect(ctx.nativeHosts!.status().providerV3.routing).toBe('ready-v3-facade');
      expect(ctx.nativeHosts!.status().providerV3.active).toBe(false);

      // 1. Real Local · Strata turn through ManagedSessions -> ProviderV3Facade -> real LocalStrataDriver -> standIn server!
      const localSess = managed.create({
        idempotencyKey: 'create-strata-v3',
        provider: 'local',
        title: 'Strata V3 Live',
        config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
      });
      const localSend = await managed.send(localSess.id, { idempotencyKey: 'k-strata-1', text: 'Ping Strata via V3' });
      await vi.waitFor(() => {
        const snap = managed.snapshot(localSess.id);
        expect(snap.session.execution).toBe('finished');
      }, { timeout: 10_000 });

      // Fault 11: ONLY AFTER a turn has genuinely routed through V3 (`turnsStarted > 0`) does status become `live-v3-facade` (`active: true`)!
      expect(ctx.nativeHosts!.status().providerV3.routing).toBe('live-v3-facade');
      expect(ctx.nativeHosts!.status().providerV3.active).toBe(true);

      const localAction = managed.snapshot(localSess.id).actions.find((a) => a.id === localSend.id) as ProviderV3StampedAction | undefined;
      expect(localAction?.handledBy).toBe('provider-v3');
      expect(facade.getRoutingStats().turnsStarted).toBe(1);
      expect(facade.getRoutingStats().turnsCompleted).toBe(1);
      expect(facade.getRoutingStats().byProvider.local?.turnsCompleted).toBe(1);
      expect(standIn.requests.length).toBeGreaterThanOrEqual(1);

      // 2. Register an interactive stand-in V3 driver on `claude` to prove approval answer, cooperative cancel, and rename routing!
      const v3Caps = makeCaps();
      let cancelInvoked = false;
      let renameSeen = '';
      let releaseCancelWait: (() => void) | undefined;
      facade.registerDriver(
        {
          id: 'claude',
          lifecycle: 'persistent',
          capabilities: v3Caps,
          async respondControl() { return { accepted: true, state: 'resolved' }; },
          async renameTitle(_sid, title) { renameSeen = title; return { synced: true, title }; },
          async openSession(spec): Promise<ProviderSession> {
            return {
              sessionId: spec.sessionId,
              provider: 'claude',
              lifecycle: 'persistent',
              visibility: spec.visibility,
              nativeId: spec.nativeId ?? `claude-v3-${spec.sessionId}`,
              capabilities: v3Caps,
              async respondControl() { return { accepted: true, state: 'resolved' }; },
              async renameTitle(title) { renameSeen = title; return { synced: true, title }; },
              async dispatchTurn(input, sink) {
                sink.identified?.(spec.nativeId ?? `claude-v3-${spec.sessionId}`);
                sink.acknowledged?.(`turn-${input.operationId}`);
                if (input.text === 'HOLD_CANCEL') {
                  await new Promise<void>((r) => { releaseCancelWait = r; });
                  return {
                    operationId: input.operationId,
                    state: 'interrupted',
                    executionEnded: true,
                    resourceState: 'resources_released',
                  };
                }
                let chosen = '';
                await new Promise<void>((resolve) => {
                  sink.requestControl!(
                    {
                      requestId: `ctrl-${input.operationId}`,
                      sessionId: spec.sessionId,
                      operationId: input.operationId,
                      kind: 'approval',
                      title: 'Approve V3 tool',
                      detail: 'Run safe check',
                      scope: 'workspace',
                      decisions: ['allow-once', 'deny'],
                      createdAt: new Date().toISOString(),
                    },
                    async (resp) => {
                      chosen = resp.decision;
                      resolve();
                      return { accepted: true, state: 'resolved' };
                    },
                  );
                });
                sink.emit({ kind: 'text', text: `V3_APPROVED:${chosen}` });
                return {
                  operationId: input.operationId,
                  state: 'finished',
                  text: `V3_APPROVED:${chosen}`,
                  executionEnded: true,
                  resourceState: 'resources_released',
                };
              },
              async cancelTurn() {
                cancelInvoked = true;
                releaseCancelWait?.();
                return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
              },
              async close() { /* noop */ },
            };
          },
        },
        { replace: true },
      );

      const claudeSess = managed.create({
        idempotencyKey: 'create-claude-v3',
        provider: 'claude',
        title: 'Claude V3 Live',
        config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', trustRuntime: true },
      });

      // Turn A: approval round-trip routed through ManagedSessions.answer -> ProviderV3Facade.answerControl!
      const sendA = await managed.send(claudeSess.id, { idempotencyKey: 'k-claude-1', text: 'Need approval' });
      let pendingReqId = '';
      let pendingBinding = '';
      await vi.waitFor(() => {
        const req = managed.snapshot(claudeSess.id).requests.find((r) => r.state === 'pending');
        expect(req).toBeTruthy();
        pendingReqId = req!.id;
        pendingBinding = req!.binding;
      }, { timeout: 10_000 });

      await managed.answer(pendingReqId, pendingBinding, { decision: 'allow-once' });
      await vi.waitFor(() => {
        expect(managed.snapshot(claudeSess.id).session.execution).toBe('finished');
      }, { timeout: 10_000 });

      const claudeActionA = managed.snapshot(claudeSess.id).actions.find((a) => a.id === sendA.id) as ProviderV3StampedAction | undefined;
      expect(claudeActionA?.handledBy).toBe('provider-v3');
      expect(facade.getRoutingStats().controlsAnswered).toBe(1);
      expect(facade.getRoutingStats().byProvider.claude?.controlsAnswered).toBe(1);

      // Turn B: cooperative cancel routed through ManagedSessions.interrupt -> ProviderV3Facade.cancelTurn!
      await managed.send(claudeSess.id, { idempotencyKey: 'k-claude-2', text: 'HOLD_CANCEL' });
      await vi.waitFor(() => expect(releaseCancelWait).toBeTruthy(), { timeout: 10_000 });
      await managed.interrupt(claudeSess.id, 'Stop', { cooperative: true });
      await vi.waitFor(() => {
        expect(managed.snapshot(claudeSess.id).session.execution).toBe('interrupted');
      }, { timeout: 10_000 });
      expect(cancelInvoked).toBe(true);
      expect(facade.getRoutingStats().cancels).toBe(1);

      // Rename routed through ManagedSessions.rename -> ProviderV3Facade.renameConversation!
      const renamed = await managed.rename(claudeSess.id, 'Claude V3 Renamed');
      expect(renamed.title).toBe('Claude V3 Renamed');
      expect(renameSeen).toBe('Claude V3 Renamed');
      expect(facade.getRoutingStats().renames).toBe(1);

      await managed.shutdown();
      await ctx.nativeHosts!.stop();
    } finally {
      await standIn.close();
    }
  }, 30_000);

  it('appends compact JSONL routing audit records when LATTICE_V3_ROUTE_AUDIT_LOG is set (never logging prompts/secrets; no-op when unset)', async () => {
    const dataDir = mkTemp('lattice-audit-hook-');
    const auditFile = path.join(dataDir, 'v3-audit.jsonl');
    const prevAudit = process.env.LATTICE_V3_ROUTE_AUDIT_LOG;
    try {
      delete process.env.LATTICE_V3_ROUTE_AUDIT_LOG;
      const facade = new ProviderV3Facade({ dataDir });
      const caps = makeCaps({ interactiveApprovals: false, interactiveQuestions: false });
      facade.registerDriver({
        id: 'codex',
        lifecycle: 'pooled',
        capabilities: caps,
        async renameTitle(_sid, title) { return { synced: true, title }; },
        async openSession(spec): Promise<ProviderSession> {
          return {
            sessionId: spec.sessionId,
            provider: 'codex',
            lifecycle: 'pooled',
            visibility: spec.visibility,
            nativeId: `codex-${spec.sessionId}`,
            capabilities: caps,
            async renameTitle(title) { return { synced: true, title }; },
            async dispatchTurn(input, sink) {
              sink.identified?.(`codex-${spec.sessionId}`);
              sink.acknowledged?.(`turn-${input.operationId}`);
              return { operationId: input.operationId, state: 'finished', text: 'ok', executionEnded: true, resourceState: 'resources_released' };
            },
            async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
            async close() { /* noop */ },
          };
        },
      });

      await facade.openOrResume({
        sessionId: 'sess-audit-1',
        provider: 'codex',
        cwd: dataDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      });
      await facade.sendTurn({
        operationId: 'op-audit-off',
        orderingScope: 'scope-audit',
        sessionId: 'sess-audit-1',
        fencingEpoch: 1,
        text: 'No audit file when env unset',
      });
      expect(fs.existsSync(auditFile)).toBe(false);

      process.env.LATTICE_V3_ROUTE_AUDIT_LOG = auditFile;
      await facade.sendTurn({
        operationId: 'op-audit-on',
        orderingScope: 'scope-audit',
        sessionId: 'sess-audit-1',
        fencingEpoch: 2,
        text: 'SUPER_SECRET_PROMPT_TOKEN_999 must never appear in audit log',
      });
      await facade.renameConversation('sess-audit-1', 'Audited Title');

      const raw = fs.readFileSync(auditFile, 'utf8');
      expect(raw).not.toContain('SUPER_SECRET_PROMPT_TOKEN_999');
      const lines = raw.trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({ provider: 'codex', op: 'sendTurn', sessionId: 'sess-audit-1', handledBy: 'provider-v3' });
      expect(lines[1]).toMatchObject({ provider: 'codex', op: 'renameConversation', sessionId: 'sess-audit-1', handledBy: 'provider-v3' });
      expect(Object.keys(lines[0]!).sort()).toEqual(['handledBy', 'op', 'provider', 'sessionId', 'ts']);

      await facade.dispose();
    } finally {
      if (prevAudit === undefined) delete process.env.LATTICE_V3_ROUTE_AUDIT_LOG;
      else process.env.LATTICE_V3_ROUTE_AUDIT_LOG = prevAudit;
    }
  });

  it('Fault B: standalone facade.resumeHeld() preserves remaining FIFO turns on disk and in memory when item 1 fails', async () => {
    const dataDir = mkTemp('lattice-resume-held-fifo-');
    const pauseFile = path.join(dataDir, PAUSE_STATE_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(pauseFile), { recursive: true });
    // Seed 3 held turns persisted from a previous boot (no in-memory waiters), where op-1 has a stale epoch and op-2/op-3 are valid.
    const facade1 = new ProviderV3Facade({ dataDir });
    const dispatched: string[] = [];
    const caps = makeCaps({ interactiveApprovals: false, interactiveQuestions: false });
    const registerTestDriver = (f: ProviderV3Facade) => {
      f.registerDriver({
        id: 'claude',
        lifecycle: 'persistent',
        capabilities: caps,
        async renameTitle(_sid, title) { return { synced: true, title }; },
        async openSession(spec) {
          return {
            sessionId: spec.sessionId,
            provider: 'claude',
            lifecycle: 'persistent',
            visibility: spec.visibility,
            nativeId: 'nat-held-1',
            capabilities: caps,
            async dispatchTurn(input) {
              dispatched.push(`${input.operationId}:${input.text}`);
              return { operationId: input.operationId, state: 'finished', text: input.text, executionEnded: true, resourceState: 'resources_released' };
            },
            async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
            async close() { /* noop */ },
          };
        },
      });
    };
    registerTestDriver(facade1);
    await facade1.openOrResume({ sessionId: 's-fifo', provider: 'claude', cwd: dataDir, visibility: 'durable', confinement: 'project-restricted' });
    // Advance ledger epoch to 2 so a persisted held item with epoch 1 fails with STALE_FENCING_EPOCH!
    await facade1.sendTurn({ operationId: 'op-seed', orderingScope: 's-fifo', sessionId: 's-fifo', fencingEpoch: 2, text: 'seed' });
    await facade1.dispose();

    fs.writeFileSync(pauseFile, JSON.stringify({
      version: 1,
      mode: 'running',
      heldQueue: [
        { operationId: 'op-fail-1', orderingScope: 's-fifo', sessionId: 's-fifo', fencingEpoch: 1, text: 'stale-first', heldAt: '2026-12-04T00:00:01Z', reason: 'paused' },
        { operationId: 'op-ok-2', orderingScope: 's-fifo', sessionId: 's-fifo', fencingEpoch: 3, text: 'second', heldAt: '2026-12-04T00:00:02Z', reason: 'paused' },
        { operationId: 'op-ok-3', orderingScope: 's-fifo', sessionId: 's-fifo', fencingEpoch: 4, text: 'third', heldAt: '2026-12-04T00:00:03Z', reason: 'paused' },
        { operationId: 'op-ok-2', orderingScope: 's-fifo', sessionId: 's-fifo', fencingEpoch: 3, text: 'dup-second', heldAt: '2026-12-04T00:00:04Z', reason: 'paused' },
      ],
    }), 'utf8');

    const facade2 = new ProviderV3Facade({ dataDir });
    registerTestDriver(facade2);
    await facade2.openOrResume({ sessionId: 's-fifo', provider: 'claude', cwd: dataDir, visibility: 'durable', confinement: 'project-restricted' });

    // Item 1 throws STALE_FENCING_EPOCH; items 2 and 3 MUST remain preserved on disk AND in memory in FIFO order!
    await expect(facade2.resumeHeld()).rejects.toMatchObject({ code: 'STALE_FENCING_EPOCH' });
    expect(facade2.listHeldTurns().map((h) => h.operationId)).toEqual(['op-ok-2', 'op-ok-3']);
    const persistedAfterFail = JSON.parse(fs.readFileSync(pauseFile, 'utf8')) as { heldQueue: Array<{ operationId: string }> };
    expect(persistedAfterFail.heldQueue.map((h) => h.operationId)).toEqual(['op-ok-2', 'op-ok-3']);

    // Subsequent resumeHeld() replays items 2 and 3 ONCE each in strict FIFO order.
    const replayed = await facade2.resumeHeld();
    expect(replayed.map((r) => r.operationId)).toEqual(['op-ok-2', 'op-ok-3']);
    expect(dispatched).toEqual(['op-seed:seed', 'op-ok-2:second', 'op-ok-3:third']);
    expect(facade2.listHeldTurns()).toEqual([]);

    // Re-running resumeHeld() never sends anything a second time.
    expect(await facade2.resumeHeld()).toEqual([]);
    expect(dispatched).toHaveLength(3);
    await facade2.dispose();
  });

  it('Item 1 (index.ts): registerDefaultV3Drivers preserves vaultWrite.writer for ACP dialects and Antigravity per-turn', async () => {
    const dataDir = mkTemp('lattice-acp-writer-');
    const facade = new ProviderV3Facade({ dataDir });
    const fakeWriter = { write: vi.fn(), create: vi.fn(), edit: vi.fn() } as unknown as NonNullable<RuntimeSpec['vaultWrite']>['writer'];
    const set = registerDefaultV3Drivers(facade, { dataDir });

    const sampleSpec = {
      sessionId: 'sess-acp-writer',
      provider: 'grok' as const,
      cwd: dataDir,
      visibility: 'durable' as const,
      confinement: 'trusted' as const,
      vaultWrite: { path: path.join(dataDir, 'vault'), writer: fakeWriter },
    };

    const grokResolve = (set.drivers.grok as unknown as { resolveSessionPolicy?: (s: typeof sampleSpec) => { vaultWrite?: { path: string; writer?: unknown } } }).resolveSessionPolicy;
    const resolvedGrok = grokResolve?.(sampleSpec);
    expect(resolvedGrok?.vaultWrite?.path).toBe(sampleSpec.vaultWrite.path);
    expect(resolvedGrok?.vaultWrite?.writer).toBe(fakeWriter);

    const agyPerTurnFacade = new ProviderV3Facade({ dataDir: mkTemp('lattice-agy-writer-') });
    const agySet = registerDefaultV3Drivers(agyPerTurnFacade, { dataDir, antigravityMode: 'per-turn' });
    const agyResolve = (agySet.drivers.antigravity as unknown as { resolveVaultWrite?: (s: typeof sampleSpec) => { path: string; writer?: unknown } }).resolveVaultWrite;
    const resolvedAgy = agyResolve?.({ ...sampleSpec, provider: 'antigravity' as unknown as 'grok' });
    expect(resolvedAgy?.writer).toBe(fakeWriter);

    await facade.dispose();
    await agyPerTurnFacade.dispose();
  });

  it('Fault E (facade): refuses renameConversation, rewindConversation, and compactConversation with TURN_ACTIVE while a turn is active', async () => {
    const dataDir = mkTemp('lattice-active-turn-refusal-');
    const facade = new ProviderV3Facade({ dataDir });
    let started!: () => void;
    const inTurn = new Promise<void>((r) => { started = r; });
    let finish!: () => void;
    const release = new Promise<void>((r) => { finish = r; });
    const caps = makeCaps({ fork: true, rewind: true, compact: true, nativeTitleSync: true });
    facade.registerDriver({
      id: 'codex',
      lifecycle: 'pooled',
      capabilities: caps,
      async respondControl() { return { accepted: true, state: 'resolved' }; },
      async renameTitle(_sid, title) { return { synced: true, title }; },
      async forkSession(_sid, opts) { return this.openSession({ sessionId: opts.newSessionId, provider: 'codex', cwd: dataDir, visibility: 'durable', confinement: 'project-restricted' }); },
      async rewindSession() { return { rewound: true, nativeId: 'rw' }; },
      async compactSession() { return { compacted: true, summary: 'ok' }; },
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          provider: 'codex',
          lifecycle: 'pooled',
          visibility: spec.visibility,
          capabilities: caps,
          async respondControl() { return { accepted: true, state: 'resolved' }; },
          async renameTitle(title) { return { synced: true, title }; },
          async rewind() { return { rewound: true, nativeId: 'rw' }; },
          async compact() { return { compacted: true, summary: 'ok' }; },
          async dispatchTurn(input) {
            started();
            await release;
            return { operationId: input.operationId, state: 'finished', text: 'done', executionEnded: true, resourceState: 'resources_released' };
          },
          async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
          async close() { /* noop */ },
        };
      },
    });
    await facade.openOrResume({ sessionId: 's-busy', provider: 'codex', cwd: dataDir, visibility: 'durable', confinement: 'project-restricted', title: 'Original' });
    const turnPromise = facade.sendTurn({ operationId: 'op-busy', orderingScope: 's-busy', sessionId: 's-busy', fencingEpoch: 1, text: 'working' });
    await inTurn;

    await expect(facade.renameConversation('s-busy', 'Mid-turn Rename')).rejects.toMatchObject({ code: 'TURN_ACTIVE' });
    await expect(facade.rewindConversation('s-busy', { steps: 1 })).rejects.toMatchObject({ code: 'TURN_ACTIVE' });
    await expect(facade.compactConversation('s-busy', { instructions: 'trim' })).rejects.toMatchObject({ code: 'TURN_ACTIVE' });
    expect(facade.getDescriptor('s-busy')?.title).toBe('Original');

    finish();
    await turnPromise;
    expect((await facade.renameConversation('s-busy', 'After Turn')).title).toBe('After Turn');
    expect((await facade.rewindConversation('s-busy', { steps: 1 })).rewound).toBe(true);
    expect((await facade.compactConversation('s-busy')).compacted).toBe(true);
    await facade.dispose();
  });

  it('J5 (standalone facade): resumeHeld preserves held turns while session has an unresolved ledger unknown turn', async () => {
    const dataDir = mkTemp('lattice-j5-facade-hold-');
    const facade = new ProviderV3Facade({ dataDir });
    const dispatched: string[] = [];
    const caps = makeCaps({ interactiveApprovals: false, interactiveQuestions: false, nativeTitleSync: false });
    facade.registerDriver({
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: caps,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          lifecycle: 'persistent',
          visibility: spec.visibility,
          capabilities: caps,
          async dispatchTurn(input) {
            dispatched.push(input.text);
            return { operationId: input.operationId, state: 'finished', text: `ok:${input.text}`, executionEnded: true, resourceState: 'resources_released' };
          },
          async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
          async close() { /* noop */ },
        };
      },
    });
    await facade.openOrResume({ sessionId: 's-hold', provider: 'claude', cwd: dataDir, visibility: 'durable', confinement: 'project-restricted' });

    facade.pause('Hold before unknown');
    const heldPromise = facade.sendTurn({ operationId: 'op-held-j5', orderingScope: 's-hold', sessionId: 's-hold', fencingEpoch: 2, text: 'Wait for verdict' });
    expect(facade.listHeldTurns('s-hold').map((h) => h.operationId)).toEqual(['op-held-j5']);

    // Seed an unresolved unknown turn in SendLedger.
    facade.core.ledger.recordIntent({ operationId: 'v3-unknown:prior', orderingScope: 's-hold', sessionId: 's-hold', provider: 'claude', fencingEpoch: 1, text: 'Prior uncertain' });
    facade.core.ledger.beginSubmission('v3-unknown:prior', 'gen-1');
    facade.core.ledger.settleTerminal('v3-unknown:prior', { status: 'unknown', executionEnded: false, resourceState: 'release_unconfirmed', error: 'Unconfirmed' });

    // Resuming while unknown is unresolved MUST preserve the held turn without failing or draining it!
    expect(await facade.resume()).toEqual([]);
    expect(facade.listHeldTurns('s-hold').map((h) => h.operationId)).toEqual(['op-held-j5']);
    expect(dispatched).toEqual([]);

    // Once resolved, resumeHeld dispatches the preserved held turn cleanly once.
    facade.resolveUnknownTurn('v3-unknown:prior', { source: 'user', verdict: 'not-delivered', finalStatus: 'failed' });
    const resumed = await facade.resumeHeld('s-hold');
    expect(resumed).toHaveLength(1);
    expect((await heldPromise).result.text).toBe('ok:Wait for verdict');
    expect(dispatched).toEqual(['Wait for verdict']);
    expect(facade.listHeldTurns('s-hold')).toEqual([]);
    await facade.dispose();
  });
});
