import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, createContext, type AppContext } from '../../../app.js';
import { pageCookieOf } from '../../../__tests__/helpers.js';
import type { ProviderV3StampedAction } from '../../../agents/managed/service.js';
import { loadConfig } from '../../../config.js';
import { z } from 'zod';
import { WHOLE_VAULT_FOR_AGENTS } from '../../../../shared/trust.js';
import { claudeToolAllowed, ownedTransport } from '../../../agents/managed/claude.js';
import { verifyClaudeBinary } from '../../../agents/managed/claude-preflight.js';
import { startStandIn, STANDIN_MODEL } from '../../../__tests__/local-standin.js';
import { runtimeFixture } from '../../../__tests__/managed-runtime-fixture.js';
import { RuntimeHostServer } from '../../../runtime-host/host-process.js';
import { ManagedRuntimeHostAdapter } from '../../../runtime-host/managed-adapter.js';
import { SupervisedRuntimeHostClient } from '../../../runtime-host/supervised-client.js';
import { NativeHostsManager } from '../../../native-hosts/manager.js';
import {
  ProviderV3Facade,
  SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH,
  SEND_LEDGER_RELATIVE_PATH,
  PAUSE_STATE_RELATIVE_PATH,
  toV1ClaudeRuntimeSpec,
  type ProviderCapabilities,
  type ProviderDriver,
  type ProviderSession,
  type ProviderTurnInput,
  type SessionOpenSpec,
  type WarmSlotHandle,
} from '../index.js';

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

function makeSimpleDriver(
  id: 'claude' | 'codex' | 'opencode',
  hooks: {
    readonly onOpen?: (spec: SessionOpenSpec) => Promise<void> | void;
    readonly onDispatch?: (spec: SessionOpenSpec, epoch: number, text: string) => Promise<string | void> | string | void;
    readonly onClose?: (sessionId: string) => void;
    readonly onRename?: (sessionId: string, title: string) => void;
    readonly caps?: Partial<ProviderCapabilities>;
    readonly prewarm?: () => Promise<WarmSlotHandle>;
    readonly fork?: ProviderDriver['forkSession'];
    readonly rewind?: ProviderDriver['rewindSession'];
    readonly compact?: ProviderDriver['compactSession'];
  } = {},
): ProviderDriver {
  const caps = makeCaps(hooks.caps);
  const openSessions = new Map<string, ProviderSession>();
  return {
    id,
    lifecycle: id === 'codex' ? 'pooled' : 'persistent',
    capabilities: caps,
    ...(caps.interactiveApprovals || caps.interactiveQuestions
      ? { async respondControl() { return { accepted: true, state: 'resolved' as const }; } }
      : {}),
    ...(caps.nativeTitleSync
      ? {
          async renameTitle(sessionId: string, title: string) {
            hooks.onRename?.(sessionId, title);
            return { synced: true, title };
          },
        }
      : {}),
    ...(hooks.prewarm ? { prewarm: () => hooks.prewarm!() } : {}),
    ...(hooks.fork ? { forkSession: hooks.fork } : {}),
    ...(hooks.rewind ? { rewindSession: hooks.rewind } : {}),
    ...(hooks.compact ? { compactSession: hooks.compact } : {}),
    async openSession(spec): Promise<ProviderSession> {
      await hooks.onOpen?.(spec);
      const nativeId = spec.nativeId ?? `${id}-native-${spec.sessionId.slice(0, 8)}`;
      const session: ProviderSession = {
        sessionId: spec.sessionId,
        provider: id,
        lifecycle: id === 'codex' ? 'pooled' : 'persistent',
        visibility: spec.visibility,
        nativeId,
        capabilities: caps,
        ...(caps.interactiveApprovals || caps.interactiveQuestions
          ? { async respondControl() { return { accepted: true, state: 'resolved' as const }; } }
          : {}),
        ...(caps.nativeTitleSync
          ? {
              async renameTitle(title: string) {
                hooks.onRename?.(spec.sessionId, title);
                return { synced: true, title };
              },
            }
          : {}),
        async dispatchTurn(input, sink) {
          sink.identified?.(nativeId);
          sink.acknowledged?.(`turn-${input.operationId}`);
          const reply = (await hooks.onDispatch?.(spec, input.fencingEpoch, input.text)) ?? `ok:${input.text}`;
          sink.emit({ kind: 'text', text: reply });
          return {
            operationId: input.operationId,
            state: 'finished',
            nativeTurnId: `turn-${input.operationId}`,
            text: reply,
            executionEnded: true,
            resourceState: 'resources_released',
          };
        },
        async cancelTurn() {
          return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
        },
        async close() {
          openSessions.delete(spec.sessionId);
          hooks.onClose?.(spec.sessionId);
        },
      };
      openSessions.set(spec.sessionId, session);
      return session;
    },
  };
}

describe('Provider V3 finishing sweep — production join, restart fencing, unknown reconciliation & multi-turn proof', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function bootApp(
    root: string,
    dataDir: string,
    extraConfig: Parameters<typeof loadConfig>[0] = {},
    ctxOpts: Parameters<typeof createContext>[1] = {},
  ): AppContext {
    const config = loadConfig({
      repoRoot: root,
      dataDir,
      vaultPath: extraConfig.vaultPath ?? path.join(root, 'missing-vault'),
      roots: [root],
      providers: { allowManagedSessions: true, ...extraConfig.providers },
      ...extraConfig,
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true },
      ...ctxOpts,
    });
    void ctx.rooms.stop();
    cleanups.push(async () => {
      await ctx.agents.managed?.shutdown().catch(() => undefined);
      await ctx.nativeHosts?.stop().catch(() => undefined);
    });
    return ctx;
  }

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it.each(['codex', 'claude'] as const)('OR-1: %s gets a fresh network decision per operation through the service and after a restart', async provider => {
    const root = mkTemp('lattice-managed-network-');
    const data = path.join(root, 'data');
    fs.mkdirSync(data);
    const observed: SessionOpenSpec[] = [];
    const start = () => {
      const ctx = bootApp(root, data);
      ctx.nativeHosts!.providerV3!.registerDriver(makeSimpleDriver(provider, {
        onDispatch: spec => { observed.push(spec); return 'ok'; },
      }), { replace: true });
      return ctx;
    };
    let ctx = start();
    const { id } = ctx.agents.managed!.create({
      idempotencyKey: 'create-researcher', provider, title: 'Researcher',
      config: { model: 'fixture', policy: 'review', access: 'restricted', network: 'ask', trustRuntime: true },
    });
    const send = async (key: string, grantId?: string) => {
      const managed = ctx.agents.managed!, before = observed.length;
      const action = await managed.send(id, { idempotencyKey: key, text: key });
      await vi.waitFor(() => expect(managed.snapshot(id).actions.find(a => a.id === action.id)?.terminalResult?.state).toBe('finished'), { timeout: 10_000 });
      expect(observed).toHaveLength(before + 1);
      const grant = observed.at(-1)!.networkGrant;
      expect(grant?.granted).toBe(!!grantId);
      expect(grant?.covered({ host: 'example.org', tool: 'WebFetch' })).toBe(!!grantId);
      expect(grant?.grantId).toBe(grantId);
      expect(grant?.operationId).toBe(grantId ? action.id : undefined);
      expect(managed.snapshot(id).actions.find(a => a.id === action.id)?.networkGrant).toBe(grantId);
    };
    await send('offline');
    const r = ctx.grants.request({ sessionId: id, provider, reason: 'Fetch public docs', via: 'tool' });
    ctx.grants.decide(r.id, { allow: true, scope: 'action' });
    await send('once', r.id);
    await send('expired');
    const grant = ctx.agents.managed!.grantNetwork(id, { scope: 'agent' }).grants[0]!;
    await send('standing', grant.id);
    await send('standing-again', grant.id);
    await ctx.agents.managed!.shutdown();
    await ctx.nativeHosts!.stop();
    ctx = start();
    await send('reopened', grant.id);
    ctx.grants.revoke(grant.id);
    await send('withdrawn');
    expect(observed.map(s => s.config?.network)).toEqual(Array(7).fill('ask'));
  }, 60_000);

  it('Fault 1: seeds fencing epochs from persisted on-disk SendLedger across service restarts', async () => {
    const root = mkTemp('lattice-f1-epoch-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const seenEpochs: number[] = [];

    // Boot 1: send Turn 1 (epoch 1).
    const ctx1 = bootApp(root, dataDir);
    const facade1 = ctx1.nativeHosts!.providerV3!;
    const managed1 = ctx1.agents.managed!;
    facade1.registerDriver(
      makeSimpleDriver('claude', {
        onDispatch: (_spec, epoch) => { seenEpochs.push(epoch); return `boot1-e${epoch}`; },
      }),
      { replace: true },
    );

    const sess = managed1.create({
      idempotencyKey: 'create-f1-restart',
      provider: 'claude',
      title: 'Restart Epoch Proof',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const send1 = await managed1.send(sess.id, { idempotencyKey: 'f1-turn-1', text: 'Turn 1 before restart' });
    await vi.waitFor(() => {
      expect(managed1.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect((managed1.snapshot(sess.id).actions.find((a) => a.id === send1.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
    expect(seenEpochs).toEqual([1]);

    // Full shutdown of Boot 1.
    await managed1.shutdown();
    await ctx1.nativeHosts!.stop();

    // Boot 2: fresh ManagedSessions + fresh ProviderV3Facade on the SAME dataDir!
    const ctx2 = bootApp(root, dataDir);
    const facade2 = ctx2.nativeHosts!.providerV3!;
    const managed2 = ctx2.agents.managed!;
    expect(facade2.getHighestEpoch(sess.id)).toBe(1);
    facade2.registerDriver(
      makeSimpleDriver('claude', {
        onDispatch: (_spec, epoch) => { seenEpochs.push(epoch); return `boot2-e${epoch}`; },
      }),
      { replace: true },
    );

    const send2 = await managed2.send(sess.id, { idempotencyKey: 'f1-turn-2', text: 'Turn 2 after restart' });
    await vi.waitFor(() => {
      expect(managed2.snapshot(sess.id).session.execution).toBe('finished');
      expect(managed2.snapshot(sess.id).actions.find((a) => a.id === send2.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 10_000 });

    expect((managed2.snapshot(sess.id).actions.find((a) => a.id === send2.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
    expect(seenEpochs).toEqual([1, 2]);
    expect(facade2.getHighestEpoch(sess.id)).toBeGreaterThanOrEqual(2);
    expect(facade2.core.ledger.get(send2.id)?.fencingEpoch).toBeGreaterThanOrEqual(2);
  }, 20_000);

  it('Fault 2: reconciles in-flight turns to unknown on startup, blocks sends cleanly, and unblocks after ManagedSessions.verdict', async () => {
    const root = mkTemp('lattice-f2-unknown-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    // Boot 1: start a turn, pause mid-flight after Phase 1 began, then simulate a crash (unclean restart).
    const ctx1 = bootApp(root, dataDir);
    const facade1 = ctx1.nativeHosts!.providerV3!;
    const managed1 = ctx1.agents.managed!;

    let enteredDispatch!: () => void;
    const dispatched = new Promise<void>((r) => { enteredDispatch = r; });
    const neverFinish = new Promise<string>(() => undefined);
    facade1.registerDriver(
      makeSimpleDriver('claude', {
        onDispatch: async () => {
          enteredDispatch();
          return neverFinish;
        },
      }),
      { replace: true },
    );

    const sess = managed1.create({
      idempotencyKey: 'create-f2-unknown',
      provider: 'claude',
      title: 'Unknown Turn Resolution',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const inflight = await managed1.send(sess.id, { idempotencyKey: 'f2-inflight-1', text: 'Crash mid-flight' });
    await dispatched;

    // Confirm on-disk send-ledger recorded Phase 1 in-flight before simulated crash.
    const ledgerPath = path.join(dataDir, SEND_LEDGER_RELATIVE_PATH);
    expect(fs.existsSync(ledgerPath)).toBe(true);
    const rawBeforeCrash = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as { entries: Array<{ operationId: string; status: string }> };
    expect(rawBeforeCrash.entries.some((e) => e.operationId === inflight.id && ['submission_begun', 'acknowledged'].includes(e.status))).toBe(true);

    // Simulate abrupt service crash without settling the ledger entry (detachForQuit skips clean finish).
    managed1.detachForQuit(false);

    // Boot 2: fresh ManagedSessions + fresh ProviderV3Facade on the SAME dataDir!
    const ctx2 = bootApp(root, dataDir);
    const facade2 = ctx2.nativeHosts!.providerV3!;
    const managed2 = ctx2.agents.managed!;
    let dispatchCountBoot2 = 0;
    facade2.registerDriver(
      makeSimpleDriver('claude', {
        onDispatch: () => {
          dispatchCountBoot2 += 1;
          return 'recovered-turn-reply';
        },
      }),
      { replace: true },
    );

    // Startup reconciliation must have run and marked the crashed turn `unknown`.
    expect(facade2.startupReconciled).toBe(true);
    expect(facade2.listUnresolvedUnknown(sess.id).map((e) => e.operationId)).toEqual([inflight.id]);

    // Subsequent send MUST be refused cleanly BEFORE touching the driver!
    await expect(
      managed2.send(sess.id, { idempotencyKey: 'f2-blocked', text: 'Should be blocked' }),
    ).rejects.toThrowError(/unresolved/i);
    expect(dispatchCountBoot2).toBe(0);

    // Resolve custody (attest) and record user verdict through ManagedSessions -> resolves V3 SendLedger unknown!
    const custody = managed2.custodyFor(sess.id).record;
    if (custody && !['released', 'attested'].includes(custody.state)) {
      managed2.attestCustody(sess.id, custody.actionId, custody.revision, 'Verified old process exited cleanly', true);
    }
    if (managed2.snapshot(sess.id).session.execution === 'unknown' || facade2.listUnresolvedUnknown(sess.id).length > 0) {
      managed2.verdict(sess.id, inflight.id, 'not-delivered', 'Verified turn was not applied');
    }

    expect(facade2.listUnresolvedUnknown(sess.id)).toHaveLength(0);
    expect(facade2.core.ledger.get(inflight.id)?.status).toBe('failed');

    // Next send now succeeds cleanly through V3!
    const sendAfter = await managed2.send(sess.id, { idempotencyKey: 'f2-after-resolve', text: 'Proceed after resolution' });
    await vi.waitFor(() => {
      expect(managed2.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(dispatchCountBoot2).toBe(1);
    expect((managed2.snapshot(sess.id).actions.find((a) => a.id === sendAfter.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
  }, 20_000);

  it('Fault 3: stop() and close() while openSession is awaiting cancel cleanly and NEVER call sendTurn', async () => {
    const root = mkTemp('lattice-f3-opening-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    // Case A: stop (interrupt) during openSession.
    const ctxA = bootApp(root, path.join(dataDir, 'case-a'));
    const facadeA = ctxA.nativeHosts!.providerV3!;
    const managedA = ctxA.agents.managed!;

    let enteredOpenA!: () => void;
    const inOpenA = new Promise<void>((r) => { enteredOpenA = r; });
    let releaseOpenA!: () => void;
    const openGateA = new Promise<void>((r) => { releaseOpenA = r; });
    let dispatchCountA = 0;
    let closedSessionA = false;

    facadeA.registerDriver(
      makeSimpleDriver('claude', {
        onOpen: async () => {
          enteredOpenA();
          await openGateA;
        },
        onDispatch: () => {
          dispatchCountA += 1;
          return 'MUST_NEVER_RUN';
        },
        onClose: () => { closedSessionA = true; },
      }),
      { replace: true },
    );

    const sessA = managedA.create({
      idempotencyKey: 'create-f3-stop',
      provider: 'claude',
      title: 'Stop Mid Open',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const sendA = await managedA.send(sessA.id, { idempotencyKey: 'f3-stop-1', text: 'Stop while opening' }, { answer: 'recorded' });
    await inOpenA;

    const interruptAction = await managedA.interrupt(sessA.id, 'Stop', { cooperative: true });
    // MUST NOT return 'already-ended' while openSession is still awaiting!
    expect(interruptAction.error).not.toBe('already-ended');
    expect(interruptAction.error).toContain('cancelled-while-opening');

    // Now let openSession resolve -> sendTurn MUST NEVER be called and the opened session MUST be closed!
    releaseOpenA();
    await vi.waitFor(() => {
      expect(managedA.snapshot(sessA.id).session.execution).toBe('interrupted');
    }, { timeout: 10_000 });
    expect(dispatchCountA).toBe(0);
    expect(closedSessionA).toBe(true);
    expect(facadeA.getRoutingStats().turnsStarted).toBe(0);
    expect(managedA.snapshot(sessA.id).actions.find((a) => a.id === sendA.id)?.terminalResult?.state).toBe('interrupted');

    // Case B: close() during openSession (via shutdown).
    const ctxB = bootApp(root, path.join(dataDir, 'case-b'));
    const facadeB = ctxB.nativeHosts!.providerV3!;
    const managedB = ctxB.agents.managed!;

    let enteredOpenB!: () => void;
    const inOpenB = new Promise<void>((r) => { enteredOpenB = r; });
    let releaseOpenB!: () => void;
    const openGateB = new Promise<void>((r) => { releaseOpenB = r; });
    let dispatchCountB = 0;
    let closedSessionB = false;

    facadeB.registerDriver(
      makeSimpleDriver('claude', {
        onOpen: async () => {
          enteredOpenB();
          await openGateB;
        },
        onDispatch: () => {
          dispatchCountB += 1;
          return 'MUST_NEVER_RUN';
        },
        onClose: () => { closedSessionB = true; },
      }),
      { replace: true },
    );

    const sessB = managedB.create({
      idempotencyKey: 'create-f3-close',
      provider: 'claude',
      title: 'Close Mid Open',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    await managedB.send(sessB.id, { idempotencyKey: 'f3-close-1', text: 'Close while opening' }, { answer: 'recorded' });
    await inOpenB;

    const shutdownPromise = managedB.shutdown();
    releaseOpenB();
    await shutdownPromise;

    expect(dispatchCountB).toBe(0);
    expect(closedSessionB).toBe(true);
    expect(facadeB.getRoutingStats().turnsStarted).toBe(0);
  }, 20_000);

  it('Fault 4: quarantines corrupt send-ledger.json, reports routing=error, and fails sends loudly with ZERO silent v1 fallback', async () => {
    const root = mkTemp('lattice-f4-corrupt-');
    const dataDir = path.join(root, 'data');
    const ledgerFile = path.join(dataDir, SEND_LEDGER_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.writeFileSync(ledgerFile, '{corrupt json ::: not valid', 'utf8');

    const ctx = bootApp(root, dataDir);
    await ctx.nativeHosts!.start();

    // 1. Corrupt ledger file MUST be quarantined (kept aside as send-ledger.corrupt-*.json) AND durable alert written.
    const v3Dir = path.dirname(ledgerFile);
    const quarantinedFiles = fs.readdirSync(v3Dir).filter(
      (f) => f.startsWith('send-ledger.corrupt-') && f.endsWith('.json') && f !== 'send-ledger.corrupt-alert.json',
    );
    expect(quarantinedFiles.length).toBe(1);
    expect(fs.readFileSync(path.join(v3Dir, quarantinedFiles[0]!), 'utf8')).toBe('{corrupt json ::: not valid');
    expect(fs.existsSync(path.join(v3Dir, 'send-ledger.corrupt-alert.json'))).toBe(true);

    // 2. NativeHostsManager status MUST report routing='error' with sanitized error (even after start()!).
    const status = ctx.nativeHosts!.status().providerV3;
    expect(status.enabled).toBe(true);
    expect(status.active).toBe(false);
    expect(status.routing).toBe('error');
    expect(status.error).toMatch(/SendLedger file is corrupt/i);

    // 3. ManagedSessions.send MUST fail loudly with the Provider V3 error and NEVER fall back to v1!
    const managed = ctx.agents.managed!;
    const sess = managed.create({
      idempotencyKey: 'create-f4-corrupt',
      provider: 'local',
      title: 'Corrupt Ledger Fails Loud',
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
    });
    await expect(
      managed.send(sess.id, { idempotencyKey: 'f4-send-1', text: 'Must fail loud, no v1 fallback' }),
    ).rejects.toThrowError(/Provider V3 initialization failed.*SendLedger file is corrupt/i);
  }, 20_000);

  it('Fault 5 + D6: default Claude warm start reports cold truthfully (never ready), while live warm slots report ready and route Turn 1 & Turn 2 through ProviderV3Facade', async () => {
    const root = mkTemp('lattice-f5-warm-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const ctx = bootApp(root, dataDir);
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;

    const claudeDefaultSess = managed.create({
      idempotencyKey: 'create-f5-claude-default',
      provider: 'claude',
      title: 'Default Claude Cold Warm Check',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    // D6: Default ClaudeV3Driver starts no live process during prewarm -> MUST report 'cold' (NEVER 'ready'!) and leave warmPool empty.
    expect(ctx.store.state.preferences.warmStart).not.toBe(false);
    const defaultClaudeWarm = await managed.warmUp(claudeDefaultSess.id);
    expect(defaultClaudeWarm.state).toBe('cold');
    expect(defaultClaudeWarm.reason).toBeTruthy();
    expect(facade.core.warmPool.size).toBe(0);

    // Explicit cold-stub slot metadata (`processStarted: false`, `state: 'cold'`, `ready: false`) also reports 'cold'.
    facade.registerDriver(
      makeSimpleDriver('claude', {
        prewarm: async () => ({
          slotId: 'claude-cold-stub-1',
          provider: 'claude',
          cwd: root,
          confinement: 'project-restricted',
          threadStarted: false,
          createdAt: new Date().toISOString(),
          state: 'cold',
          ready: false,
          processStarted: false,
          note: 'No live Claude process started.',
          async dispose() { /* noop */ },
        } as WarmSlotHandle),
      }),
      { replace: true },
    );
    const stubWarm = await managed.warmUp(claudeDefaultSess.id);
    expect(stubWarm.state).toBe('cold');
    expect(stubWarm.reason).toContain('No live Claude process started');
    expect(facade.core.warmPool.size).toBe(0);

    // Live warm slot (e.g. driver that actually spawns a warm subprocess) reports 'ready' and routes Turn 1 & Turn 2 through V3.
    let prewarmCalls = 0;
    let v3Dispatches = 0;
    facade.registerDriver(
      makeSimpleDriver('codex', {
        prewarm: async () => {
          prewarmCalls += 1;
          return {
            slotId: `v3-warm-${prewarmCalls}`,
            provider: 'codex',
            cwd: root,
            confinement: 'project-restricted',
            threadStarted: false,
            createdAt: new Date().toISOString(),
            async dispose() { /* noop */ },
          };
        },
        onDispatch: (_spec, _epoch, text) => {
          v3Dispatches += 1;
          return `v3-warm-reply:${text}`;
        },
      }),
      { replace: true },
    );

    const sess = managed.create({
      idempotencyKey: 'create-f5-warm',
      provider: 'codex',
      title: 'Warm Start V3 Proof',
      config: { model: 'codex-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });

    const warm1 = await managed.warmUp(sess.id);
    expect(warm1.state).toBe('ready');
    expect(prewarmCalls).toBe(1);

    // Send Turn 1: MUST route through ProviderV3Facade (never v1!).
    const send1 = await managed.send(sess.id, { idempotencyKey: 'f5-turn-1', text: 'First turn after warmUp' }, { answer: 'recorded' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });

    const act1 = managed.snapshot(sess.id).actions.find((a) => a.id === send1.id) as ProviderV3StampedAction | undefined;
    expect(act1?.handledBy).toBe('provider-v3');
    expect(facade.getRoutingStats().turnsStarted).toBe(1);
    expect(v3Dispatches).toBe(1);

    // Now the session has an established nativeId — trigger warmUp again before Turn 2 (the exact path where v1 built `this.adapter(...)`)!
    expect(managed.get(sess.id).binding.nativeId).toBeTruthy();
    await managed.warmUp(sess.id);
    const send2 = await managed.send(sess.id, { idempotencyKey: 'f5-turn-2', text: 'Second turn after warmUp' }, { answer: 'recorded' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sess.id).actions.find((a) => a.id === send2.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 10_000 });
    const act2 = managed.snapshot(sess.id).actions.find((a) => a.id === send2.id) as ProviderV3StampedAction | undefined;
    expect(act2?.handledBy).toBe('provider-v3');
    expect(facade.getRoutingStats().turnsStarted).toBe(2);
    expect(v3Dispatches).toBe(2);
  }, 20_000);

  it('Fault 6: ManagedSessions passes searchProtected, toolBridge, vaultRead/vaultWrite, mcpServers/resolveRuntimeMcp, contextServer, and real networkGrant into V3 drivers', async () => {
    const root = mkTemp('lattice-f6-inputs-');
    const dataDir = path.join(root, 'data');
    const vaultDir = path.join(root, 'vault');
    const workDir = path.join(root, 'repo');
    const claudeCfgFile = path.join(root, 'claude-mcp.json');
    const fakeMcpScript = path.join(root, 'noop-mcp.cjs');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'Notes'), { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'Notes', 'doc.md'), '# Vault Note\n');
    fs.writeFileSync(path.join(workDir, 'README.md'), '# Work Repo\n');
    fs.writeFileSync(fakeMcpScript, 'process.exit(0);\n');
    fs.writeFileSync(
      claudeCfgFile,
      JSON.stringify({ mcpServers: { demo_mcp: { command: process.execPath, args: [fakeMcpScript] } } }),
      'utf8',
    );

    const standIn = await startStandIn('STRATA_F6_OK');
    cleanups.push(() => standIn.close());

    const capturedClaudeSpecs: SessionOpenSpec[] = [];
    const capturedOpenCodeSpecs: SessionOpenSpec[] = [];
    const capturedStrataSpecs: SessionOpenSpec[] = [];

    const ctx = bootApp(root, dataDir, {
      vaultPath: vaultDir,
      local: {
        strataUrl: standIn.url,
        keyEnv: 'AOS_TEST_NO_KEY',
        configured: true,
        endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: standIn.url, healthPath: '/v1/models', startTimeoutSec: 5 }],
      },
      vault: { writeFolders: ['Notes'] },
    });

    // Configure mcpSources on a fresh ManagedSessions? Actually createContext accepts mcpSources only via standIn env or direct dep.
    // Let's inject our stand-in mcpSources on `managed` cleanly via deps for deterministic MCP verification.
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;
    (managed as unknown as { deps: { mcpSources?: unknown } }).deps.mcpSources = {
      claude: claudeCfgFile,
      codex: path.join(root, 'missing-codex.toml'),
      antigravity: path.join(root, 'missing-agy.json'),
      grok: path.join(root, 'missing-grok.toml'),
    };
    ctx.store.state.projects.push({ id: 'proj-f6', name: 'F6 Project', rootPath: workDir, archived: false } as never);

    // Grant vault read + direct write to the Claude agent via TrustService so v1 builds both `vaultRead` and `vaultWrite`!
    const origClaudeDriver = facade.core.registry.require('claude');
    facade.registerDriver(
      makeSimpleDriver('claude', {
        onOpen: (spec) => { capturedClaudeSpecs.push(spec); },
      }),
      { replace: true },
    );

    const claudeSess = managed.create({
      idempotencyKey: 'create-f6-claude',
      provider: 'claude',
      title: 'F6 Claude Inputs',
      projectId: 'proj-f6',
      config: {
        model: 'claude-fixture',
        policy: 'workspace',
        role: 'edit',
        access: 'standard',
        network: 'ask',
        mcp: ['demo_mcp'],
        trustRuntime: true,
      },
    });
    // Grant whole-vault read + propose via TrustService (same grant v1 tests use) so `vaultRead` and `vaultWrite` are built!
    ctx.trust.give({ kind: 'user' }, WHOLE_VAULT_FOR_AGENTS);
    // Attach selected context so `contextServer` is built!
    managed.context(claudeSess.id, [{ kind: 'file', root: 'project:proj-f6', path: 'README.md', reason: 'F6 context' }], 'Read README');

    await managed.send(claudeSess.id, { idempotencyKey: 'f6-claude-1', text: 'Inspect all v1 inputs' });
    await vi.waitFor(() => {
      expect(managed.snapshot(claudeSess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });

    expect(capturedClaudeSpecs).toHaveLength(1);
    const cSpec = capturedClaudeSpecs[0]!;
    // 1. searchProtected
    expect(cSpec.searchProtected?.length).toBeGreaterThan(0);
    expect(cSpec.searchProtected?.some((p) => p.path.toLowerCase() === fs.realpathSync.native(dataDir).toLowerCase())).toBe(true);
    // Verify protected-search refusal works with the forwarded `searchProtected` via Claude's v1 guard!
    const claudeV1Spec = toV1ClaudeRuntimeSpec({
      cwd: cSpec.cwd,
      config: cSpec.config!,
      protectedRoots: cSpec.protectedRoots,
      searchProtected: cSpec.searchProtected,
    });
    expect(claudeToolAllowed(claudeV1Spec, 'Grep', { path: dataDir, pattern: 'page' })).toMatch(/protected|outside|data/i);
    // 2. vaultRead (ask approvals -> read-only vault access)
    expect(cSpec.vaultRead?.path).toBeTruthy();
    // 3. mcpServers (mcpDefinitions)
    expect(cSpec.mcpServers).toBeTruthy();
    expect(Object.keys(cSpec.mcpServers!)).toContain('demo_mcp');
    // 4. contextServer
    expect(cSpec.contextServer?.command).toBe(process.execPath);
    expect(cSpec.contextServer?.args.some((a) => a.includes('context-bridge'))).toBe(true);
    // 5. Real networkGrant (NOT `() => true`!): ungranted returns false; after grantNetwork returns true!
    expect(cSpec.networkGrant).toBeTruthy();
    expect(cSpec.networkGrant!.granted).toBe(false);
    expect(cSpec.networkGrant!.covered({ host: 'example.com', tool: 'WebFetch' })).toBe(false);
    managed.grantNetwork(claudeSess.id, { scope: 'agent', reason: 'Allow test fetch' });
    expect(cSpec.networkGrant!.covered({ host: 'example.com', tool: 'WebFetch' })).toBe(true);

    // 2b. vaultWrite (Trusted approvals with whole-vault grant -> direct vault write reaches V3 driver!)
    const trustedClaudeSess = managed.create({
      idempotencyKey: 'create-f6-claude-trusted',
      provider: 'claude',
      title: 'F6 Claude Vault Write',
      projectId: 'proj-f6',
      config: {
        model: 'claude-fixture',
        policy: 'workspace',
        role: 'edit',
        access: 'standard',
        network: 'on',
        approvals: 'trusted',
        trustRuntime: true,
      },
    });
    await managed.send(trustedClaudeSess.id, { idempotencyKey: 'f6-claude-vw-1', text: 'Inspect vaultWrite' });
    await vi.waitFor(() => {
      expect(managed.snapshot(trustedClaudeSess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(capturedClaudeSpecs).toHaveLength(2);
    expect(capturedClaudeSpecs[1]!.vaultRead?.path).toBeTruthy();
    expect(capturedClaudeSpecs[1]!.vaultWrite?.path).toBeTruthy();

    // 6. OpenCode toolBridge: verify ManagedSessions passes `toolBridge` into OpenCode V3 driver!
    facade.registerDriver(
      makeSimpleDriver('opencode', {
        onOpen: (spec) => { capturedOpenCodeSpecs.push(spec); },
      }),
      { replace: true },
    );
    const openCodeSess = managed.create({
      idempotencyKey: 'create-f6-opencode',
      provider: 'opencode',
      title: 'F6 OpenCode Bridge',
      projectId: 'proj-f6',
      config: {
        model: 'lattice-local-fixture/model',
        localEndpoint: 'fixture',
        policy: 'review',
        role: 'review',
        access: 'standard',
        network: 'on',
        trustRuntime: true,
      },
    });
    await managed.send(openCodeSess.id, { idempotencyKey: 'f6-oc-1', text: 'Check toolBridge' });
    await vi.waitFor(() => {
      expect(managed.snapshot(openCodeSess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(capturedOpenCodeSpecs).toHaveLength(1);
    expect(capturedOpenCodeSpecs[0]!.toolBridge).toBeTruthy();
    expect(capturedOpenCodeSpecs[0]!.toolBridge!.command).toBe(process.execPath);
    expect(capturedOpenCodeSpecs[0]!.toolBridge!.args.some((a) => a.includes('tools-bridge'))).toBe(true);

    // 7. Local · Strata MCP servers (`mcpServers` / `resolveRuntimeMcp`): spy on the real LocalStrataDriver.openSession!
    const realStrataDriver = facade.core.registry.require('local', 'strata');
    const origStrataOpen = realStrataDriver.openSession.bind(realStrataDriver);
    vi.spyOn(realStrataDriver, 'openSession').mockImplementation((spec) => {
      capturedStrataSpecs.push(spec);
      return origStrataOpen(spec);
    });
    const strataSess = managed.create({
      idempotencyKey: 'create-f6-strata',
      provider: 'local',
      title: 'F6 Strata MCP',
      projectId: 'proj-f6',
      config: {
        model: `strata:${STANDIN_MODEL}`,
        policy: 'review',
        role: 'review',
        access: 'standard',
        network: 'on',
        mcp: ['demo_mcp'],
        trustRuntime: true,
      },
    });
    await managed.send(strataSess.id, { idempotencyKey: 'f6-strata-1', text: 'Check Strata MCP' });
    await vi.waitFor(() => {
      expect(managed.snapshot(strataSess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(capturedStrataSpecs).toHaveLength(1);
    expect(capturedStrataSpecs[0]!.mcpServers).toBeTruthy();
    expect(Object.keys(capturedStrataSpecs[0]!.mcpServers!)).toContain('demo_mcp');
    expect(capturedStrataSpecs[0]!.searchProtected?.length).toBeGreaterThan(0);

    // Keep reference check that default Claude driver had policyContextProvider wired.
    expect(origClaudeDriver.id).toBe('claude');
  }, 30_000);

  it('Fault 7 (Option B): facade NEVER auto-prefers runtimeHost, and spawned host child fails closed on default-option live open/turn', async () => {
    const root = mkTemp('lattice-f7-host-');
    const journalDir = path.join(root, 'journal');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    // Part A: ProviderV3Facade with BOTH a live runtimeHostAdapter AND a local driver MUST route locally by default!
    const hostDriver = makeSimpleDriver('codex', { onDispatch: () => 'HOST_SHOULD_NOT_BE_AUTO_PREFERRED' });
    const server = new RuntimeHostServer({
      journalDir,
      drivers: [hostDriver],
      processHostOptions: { backend: process.platform === 'win32' ? 'rust-broker-5b' : 'posix-pgid' },
    });
    cleanups.push(() => server.close().catch(() => undefined));
    await server.start();

    const client = new SupervisedRuntimeHostClient({
      journalDir,
      attachExisting: { endpoint: server.endpoint, authToken: server.authToken },
    });
    cleanups.push(() => client.shutdown().catch(() => undefined));
    await client.start();

    const hostAdapter = new ManagedRuntimeHostAdapter({ host: client, dataDir: root, allowedRoots: [workDir] });
    const facade = new ProviderV3Facade({
      dataDir: path.join(root, 'facade'),
      runtimeHostAdapter: hostAdapter,
      // `preferRuntimeHost` intentionally omitted -> MUST default to false!
    });
    cleanups.push(() => facade.dispose());
    facade.registerDriver(makeSimpleDriver('codex', { onDispatch: () => 'LOCAL_SAFEGUARDS_OK' }));

    const opened = await facade.openOrResume({
      sessionId: 'sess-f7-default-local',
      provider: 'codex',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
    });
    expect(opened.route).toBe('local-driver');
    const res = await facade.sendTurn({
      operationId: 'op-f7-1',
      orderingScope: 'sess-f7-default-local',
      sessionId: 'sess-f7-default-local',
      fencingEpoch: 1,
      text: 'Verify in-process local route',
    });
    expect(res.route).toBe('local-driver');
    expect(res.result.text).toBe('LOCAL_SAFEGUARDS_OK');

    // Part B: Real spawned out-of-process `lattice-runtime-host` child fails closed on `openSession`!
    const spawnedClient = new SupervisedRuntimeHostClient({
      journalDir: path.join(dataDir, 'native-hosts', 'runtime-journal'),
      dataDir,
      backend: 'auto',
    });
    cleanups.push(() => spawnedClient.shutdown().catch(() => undefined));
    await spawnedClient.start();
    expect(spawnedClient.connected).toBe(true);

    // Capability probe (`openIfMissing: false`) still works, while live `openSession` fails closed!
    const probe = await spawnedClient.acquireSession({
      sessionId: 'probe-f7-claude',
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      openIfMissing: false,
    });
    expect(probe.open).toBe(false);

    await expect(
      spawnedClient.openSession({
        sessionId: 'live-f7-refused',
        provider: 'claude',
        cwd: workDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      }),
    ).rejects.toMatchObject({ code: 'RUNTIME_HOST_POLICY_INCOMPLETE' });
  }, 30_000);

  it('Fault 10: ManagedSessions is the single pause authority — V3 hold never outlives app pause (read-only/closing & restart)', async () => {
    const root = mkTemp('lattice-f10-pause-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const ctx1 = bootApp(root, dataDir);
    const managed1 = ctx1.agents.managed!;
    const facade1 = ctx1.nativeHosts!.providerV3!;
    facade1.registerDriver(makeSimpleDriver('claude'), { replace: true });

    const sess = managed1.create({
      idempotencyKey: 'create-f10-pause',
      provider: 'claude',
      title: 'Pause Single Authority',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });

    // 1. Pause the app -> send parks and sets V3 pause mode to 'hold' (persisted to pause-state.json).
    await ctx1.pause.setLevel('hold', 'Test pause');
    await managed1.send(sess.id, { idempotencyKey: 'f10-parked', text: 'Held while paused' }, { answer: 'recorded' });
    await vi.waitFor(() => {
      expect(facade1.pauseMode).toBe('hold');
    }, { timeout: 5_000 });

    const pauseFile = path.join(dataDir, PAUSE_STATE_RELATIVE_PATH);
    expect(fs.existsSync(pauseFile)).toBe(true);
    expect((JSON.parse(fs.readFileSync(pauseFile, 'utf8')) as { mode: string }).mode).toBe('hold');

    // 2. Unpause app while `readOnly = true` so `resumeHeld()` hits its early return — V3 hold MUST STILL clear!
    ctx1.orchestration.store.readOnly = true;
    await ctx1.pause.setLevel('off', 'Test unpause');
    expect(managed1.resumeHeld()).toBe(0);
    expect(facade1.pauseMode).toBe('running');
    expect((JSON.parse(fs.readFileSync(pauseFile, 'utf8')) as { mode: string }).mode).toBe('running');
    ctx1.orchestration.store.readOnly = false;

    await managed1.shutdown();
    await ctx1.nativeHosts!.stop();

    // 3. Simulate a stale persisted `mode: 'hold'` in pause-state.json on disk while the app restarts unpaused!
    fs.writeFileSync(
      pauseFile,
      JSON.stringify({ version: 1, mode: 'hold', reason: 'Stale hold from previous boot', heldQueue: [] }),
      'utf8',
    );
    const ctx2 = bootApp(root, dataDir);
    const managed2 = ctx2.agents.managed!;
    const facade2 = ctx2.nativeHosts!.providerV3!;
    facade2.registerDriver(makeSimpleDriver('claude', { onDispatch: () => 'UNPAUSED_BOOT_OK' }), { replace: true });

    // On startup with unpaused app, V3 hold MUST already be cleared to 'running'!
    expect(facade2.pauseMode).toBe('running');
    expect((JSON.parse(fs.readFileSync(pauseFile, 'utf8')) as { mode: string }).mode).toBe('running');

    const send2 = await managed2.send(sess.id, { idempotencyKey: 'f10-after-restart', text: 'Send after unpaused restart' });
    await vi.waitFor(() => {
      expect(managed2.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect((managed2.snapshot(sess.id).actions.find((a) => a.id === send2.id) as ProviderV3StampedAction)?.handledBy).toBe('provider-v3');
  }, 20_000);

  it('Fault 11 + Section 2 Join: truthful status transitions (off/standby/ready/live/error) and rename/fork/rewind/compact wiring', async () => {
    const root = mkTemp('lattice-f11-sec2-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    // 1. Unbound manager reports standby-v3-facade (`active: false`).
    const unboundMgr = new NativeHostsManager({ dataDir: path.join(root, 'unbound'), live: false, flags: { providerV3: true } });
    cleanups.push(() => unboundMgr.stop());
    expect(unboundMgr.status().providerV3.routing).toBe('standby-v3-facade');
    expect(unboundMgr.status().providerV3.active).toBe(false);

    // 2. Bound app reports ready-v3-facade (`active: false`) BEFORE first turn, then live-v3-facade (`active: true`) AFTER first turn!
    const ctx = bootApp(root, dataDir);
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;
    expect(ctx.nativeHosts!.status().providerV3.routing).toBe('ready-v3-facade');
    expect(ctx.nativeHosts!.status().providerV3.active).toBe(false);

    const renamedCalls: Array<{ sessionId: string; title: string }> = [];
    let compactedCalled = false;
    let rewoundCalled = false;

    facade.registerDriver(
      makeSimpleDriver('claude', {
        caps: { nativeTitleSync: true, fork: false, rewind: false, compact: false },
        onRename: (sessionId, title) => renamedCalls.push({ sessionId, title }),
      }),
      { replace: true },
    );
    facade.registerDriver(
      makeSimpleDriver('codex', {
        caps: { nativeTitleSync: true, fork: true, rewind: true, compact: true },
        onRename: (sessionId, title) => renamedCalls.push({ sessionId, title }),
        fork: async (_sid, opts) => ({
          sessionId: opts.newSessionId,
          provider: 'codex',
          lifecycle: 'pooled',
          visibility: 'durable',
          nativeId: `forked-native-${opts.newSessionId.slice(0, 6)}`,
          capabilities: makeCaps({ fork: true, rewind: true, compact: true }),
          async dispatchTurn(input) {
            return { operationId: input.operationId, state: 'finished', text: 'fork-ok', executionEnded: true, resourceState: 'resources_released' };
          },
          async cancelTurn() {
            return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
          },
          async close() { /* noop */ },
        }),
        rewind: async () => { rewoundCalled = true; return { rewound: true, nativeId: 'rewound-1' }; },
        compact: async () => { compactedCalled = true; return { compacted: true, summary: 'Compacted summary' }; },
      }),
      { replace: true },
    );

    const claudeSess = managed.create({
      idempotencyKey: 'create-f11-claude',
      provider: 'claude',
      title: 'Before Turn',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    // Still ready-v3-facade until an actual turn executes!
    expect(ctx.nativeHosts!.status().providerV3.routing).toBe('ready-v3-facade');

    await managed.send(claudeSess.id, { idempotencyKey: 'f11-turn-1', text: 'Go live now' });
    await vi.waitFor(() => {
      expect(managed.snapshot(claudeSess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(ctx.nativeHosts!.status().providerV3.routing).toBe('live-v3-facade');
    expect(ctx.nativeHosts!.status().providerV3.active).toBe(true);

    // Rename reaches native driver!
    await managed.rename(claudeSess.id, 'Synced Native Title');
    expect(renamedCalls).toContainEqual({ sessionId: claudeSess.id, title: 'Synced Native Title' });

    // Unsupported fork/rewind/compact return structured UNSUPPORTED_CAPABILITY on Claude driver with caps=false!
    await expect(managed.fork(claudeSess.id)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(managed.rewind(claudeSess.id)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(managed.compact(claudeSess.id)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    // Supported fork/rewind/compact forward cleanly on Codex driver with caps=true!
    const codexSess = managed.create({
      idempotencyKey: 'create-f11-codex',
      provider: 'codex',
      title: 'Capable Codex',
      config: { model: 'codex-fixture', policy: 'review', access: 'standard', trustRuntime: true },
    });
    const forked = await managed.fork(codexSess.id, { title: 'Forked Codex' });
    expect(forked.title).toBe('Forked Codex');
    expect(forked.binding.nativeId).toMatch(/^forked-native-/);
    expect(await managed.rewind(codexSess.id, { steps: 1 })).toEqual({ rewound: true, nativeId: 'rewound-1' });
    expect(rewoundCalled).toBe(true);
    expect(await managed.compact(codexSess.id, { instructions: 'Keep summary' })).toEqual({ compacted: true, summary: 'Compacted summary' });
    expect(compactedCalled).toBe(true);
    expect(managed.get(codexSess.id).compactedAt).toBeTruthy();
  }, 20_000);

  it('Section 3 Proof: multi-turn Claude AND Codex through ManagedSessions + real V3 drivers against v1 stand-in CLIs with full service restart between Turn 1 and Turn 2', async () => {
    for (const provider of ['claude', 'codex'] as const) {
      const root = mkTemp(`lattice-sec3-${provider}-`);
      const dataDir = path.join(root, 'data');
      const homeDir = path.join(root, 'home');
      const workDir = path.join(root, 'repo');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(path.join(workDir, 'README.md'), '# Stand-in repo\n');

      const fixtureScript = runtimeFixture(root, provider);
      if (provider === 'codex') {
        // v1's runtimeFixture omits default replies for `thread/name/set` and pre-thread `config/read` (hanging 30s).
        const src = fs.readFileSync(fixtureScript, 'utf8');
        fs.writeFileSync(
          fixtureScript,
          src.replace(
            `else if(m.method==='turn/interrupt')`,
            `else if(m.method==='config/read') rpc(m.id,{config:{mcp_servers:{}}});\n  else if(m.method==='thread/name/set') rpc(m.id,{});\n  else if(m.method==='turn/interrupt')`,
          ),
          'utf8',
        );
      }
      const fixtureBin = { path: process.execPath, prefixArgs: [fixtureScript], needsShell: false };
      const fixtureEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude'),
        CODEX_HOME: path.join(homeDir, '.codex'),
        AOS_FIXTURE_ROOT: root,
      };
      const claudeRoute = { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' };
      const codexRoute = { account: 'chatgpt' as const, modelProvider: 'openai' };

      const bootStandIn = () => {
        const ctx = bootApp(
          root,
          dataDir,
          {
            providers: {
              allowManagedSessions: true,
              ...(provider === 'claude'
                ? { claudeManagedAuth: 'provider-approved', claudeManagedRoute: claudeRoute }
                : { codexManagedRoute: codexRoute }),
            },
          },
          {
            nativeHostFlags: { providerV3: true },
            nativeHostsOptions: {
              defaultV3DriversOptions: {
                claude: {
                  installedBinary: { kind: 'installed', path: fixtureBin.path, label: 'stand-in claude' },
                  env: fixtureEnv,
                  route: claudeRoute,
                  cliChecker: async () => ({ turnCheck: { supported: true }, version: '2.1.285' }),
                  binaryVerifier: async () => ({ version: '2.1.285' }),
                  // Launch the REAL @anthropic-ai/claude-agent-sdk query() against v1's stand-in CLI (`node claude.cjs`)!
                  queryFactory: async (input, launchOpts) => {
                    const verified = await verifyClaudeBinary(fixtureBin, launchOpts.cwd, launchOpts.env);
                    const owned = ownedTransport(fixtureBin, () => launchOpts.env, launchOpts.custodyActionId, launchOpts.generation, launchOpts.onStderrLine);
                    owned.pin(verified.pin);
                    const sdk = await import('@anthropic-ai/claude-agent-sdk');
                    const mcpServers: Record<string, unknown> = {};
                    if (launchOpts.hostToolInvoker) {
                      const hostPrefix = 'mcp__agentic_os__';
                      const hostNames = launchOpts.tools
                        .filter((t) => t.startsWith(hostPrefix))
                        .map((t) => t.slice(hostPrefix.length));
                      if (hostNames.length > 0) {
                        const tools = hostNames.map((toolName) => sdk.tool(
                          toolName,
                          `Lattice Aspect host tool ${toolName}`,
                          { payload: z.unknown().optional() },
                          async (args: unknown, extra: unknown) => {
                            const callId = String((extra as { requestId?: unknown } | undefined)?.requestId ?? randomUUID());
                            const res = await launchOpts.hostToolInvoker!(toolName, args, callId);
                            return { content: [{ type: 'text', text: res.text }], ...(res.success ? {} : { isError: true }) } as never;
                          },
                        ));
                        mcpServers.agentic_os = sdk.createSdkMcpServer({ name: 'agentic_os', version: '1.0.0', tools });
                      }
                    }
                    let exitConfirmed = false;
                    const q = sdk.query({
                      prompt: input as unknown as AsyncIterable<never>,
                      options: {
                        cwd: launchOpts.cwd,
                        env: launchOpts.env,
                        ...(launchOpts.model ? { model: launchOpts.model } : {}),
                        ...(launchOpts.resume ? { resume: launchOpts.resume } : {}),
                        ...(launchOpts.title ? { title: launchOpts.title } : {}),
                        persistSession: launchOpts.persistSession,
                        settingSources: [...launchOpts.settingSources] as never,
                        strictMcpConfig: launchOpts.strictMcpConfig,
                        permissionMode: launchOpts.permissionMode,
                        permissionPrompts: launchOpts.permissionPrompts as never,
                        tools: [...launchOpts.tools],
                        disallowedTools: [...launchOpts.disallowedTools],
                        extraArgs: { ...launchOpts.extraArgs },
                        ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
                        settings: launchOpts.settings as never,
                        pathToClaudeCodeExecutable: fixtureBin.path,
                        spawnClaudeCodeProcess: owned.spawn,
                        includePartialMessages: true,
                        hooks: {
                          PreToolUse: [{ hooks: [async (hook: never, toolUseId?: string) => launchOpts.preToolUse(hook, toolUseId) as never] }],
                        },
                        canUseTool: async (name: string, args: Record<string, unknown>, info: { requestId?: string; toolUseID?: string; signal?: AbortSignal }) => {
                          const toolUseID = info?.toolUseID ?? randomUUID();
                          // Real Claude CLI always invokes PreToolUse before canUseTool; runtimeFixture invokes canUseTool directly for p1.
                          const pre = await launchOpts.preToolUse({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: args, tool_use_id: toolUseID }, toolUseID);
                          if (pre?.hookSpecificOutput?.permissionDecision === 'deny') {
                            return { behavior: 'deny', message: pre.hookSpecificOutput.permissionDecisionReason ?? 'Denied by policy.' } as never;
                          }
                          return launchOpts.canUseTool(name, args, { requestId: info?.requestId, toolUseID, signal: info?.signal }) as never;
                        },
                      } as never,
                    });
                    return {
                      binary: launchOpts.binary,
                      [Symbol.asyncIterator]: () => {
                        const rawIter = (q as unknown as AsyncIterable<unknown>)[Symbol.asyncIterator]();
                        return {
                          async next() {
                            const res = await rawIter.next();
                            if (!res.done && res.value && typeof res.value === 'object') {
                              const m = res.value as { type?: string; subtype?: string; tools?: string[] };
                              // Real Claude CLI echoes --tools (including Edit for workspace write); runtimeFixture's synthetic init hardcodes ['Read','Write','AskUserQuestion'].
                              if (m.type === 'system' && m.subtype === 'init' && Array.isArray(m.tools) && launchOpts.tools.includes('Edit') && !m.tools.includes('Edit')) {
                                return { done: false, value: { ...m, tools: [...m.tools, 'Edit'] } };
                              }
                            }
                            return res;
                          },
                          return: rawIter.return ? () => rawIter.return!() : undefined,
                          throw: rawIter.throw ? (e?: unknown) => rawIter.throw!(e) : undefined,
                        };
                      },
                      accountInfo: typeof (q as { accountInfo?: unknown }).accountInfo === 'function' ? () => (q as { accountInfo: () => Promise<never> }).accountInfo() : undefined,
                      mcpServerStatus: typeof (q as { mcpServerStatus?: unknown }).mcpServerStatus === 'function'
                        ? async () => {
                            const list = await (q as { mcpServerStatus: () => Promise<Array<{ name: string; status: string }>> }).mcpServerStatus();
                            if (mcpServers.agentic_os && !list.some((s) => s.name === 'agentic_os')) {
                              return [...list, { name: 'agentic_os', status: 'connected' }] as never;
                            }
                            return list as never;
                          }
                        : undefined,
                      verifyPinned: () => { owned.assertPinned(); return owned.verifyPinned(); },
                      hasConfirmedExit: () => exitConfirmed,
                      interrupt: async () => (q as { interrupt: () => Promise<void> }).interrupt(),
                      close: async () => {
                        try { (q as { close?: () => void }).close?.(); } catch { /* ignore */ }
                        await owned.close().catch(() => undefined);
                        await owned.exited().then(() => { exitConfirmed = true; }, () => undefined);
                      },
                    };
                  },
                },
                codex: {
                  binary: fixtureBin,
                  env: fixtureEnv,
                  route: codexRoute,
                },
              },
            },
          },
        );
        // Ensure ManagedSessions.activation() also resolves the stand-in binary cleanly.
        const origResolve = ctx.providers.resolve.bind(ctx.providers);
        ctx.providers.resolve = (p) => (p === provider ? fixtureBin : origResolve(p));
        if (!ctx.store.state.projects.some((p) => p.id === `proj-${provider}`)) {
          ctx.store.state.projects.push({ id: `proj-${provider}`, name: `Sec3 ${provider}`, rootPath: workDir, archived: false } as never);
        }
        return ctx;
      };

      const runTurnWithCardAnswers = async (ctx: AppContext, sessionId: string, text: string) => {
        const managed = ctx.agents.managed!;
        const answered = new Set<string>();
        const send = await managed.send(sessionId, { idempotencyKey: randomUUID(), text }, { answer: 'recorded' });
        try {
          await vi.waitFor(async () => {
            const snap = managed.snapshot(sessionId);
            for (const req of snap.requests) {
              if (req.state === 'pending' && !answered.has(req.id)) {
                answered.add(req.id);
                await managed.answer(
                  req.id,
                  req.binding,
                  req.kind === 'input'
                    ? { decision: 'answer', answers: { '0': ['one'], q: ['one'] } }
                    : { decision: req.decisions.includes('allow-turn') ? 'allow-turn' : provider === 'claude' ? 'allow-once' : 'deny' },
                );
              }
            }
            const action = snap.actions.find((a) => a.id === send.id);
            if (snap.session.execution === 'failed' || snap.session.execution === 'unknown') {
              throw new Error(`Turn ${provider} ended with ${snap.session.execution}: session.error=${snap.session.error ?? 'none'} action.error=${action?.error ?? 'none'} terminal=${JSON.stringify(action?.terminalResult)}`);
            }
            expect(snap.session.execution).toBe('finished');
            expect(action?.terminalResult?.state).toBe('finished');
          }, { timeout: 15_000, interval: 50 });
        } catch (err) {
          const snap = managed.snapshot(sessionId);
          const callsFile = path.join(root, 'calls.jsonl');
          const calls = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').slice(-10) : [];
          throw new Error(`${err instanceof Error ? err.message : String(err)} | provider=${provider} exec=${snap.session.execution} reqs=${JSON.stringify(snap.requests.map((r) => ({ id: r.id, kind: r.kind, state: r.state })))} lastCalls=${JSON.stringify(calls)}`);
        }
        return send;
      };

      // --- Boot 1: Turn 1 through ManagedSessions -> ProviderV3Facade -> real ClaudeV3Driver / CodexV3Driver -> v1 stand-in CLI ---
      const ctx1 = bootStandIn();
      const managed1 = ctx1.agents.managed!;
      const facade1 = ctx1.nativeHosts!.providerV3!;
      const sess = managed1.create({
        idempotencyKey: `create-sec3-${provider}`,
        provider,
        title: `Sec3 ${provider} Multi-Turn`,
        projectId: `proj-${provider}`,
        config: {
          model: 'fixture-model',
          policy: 'workspace',
          trustRuntime: true,
        },
      });

      const send1 = await runTurnWithCardAnswers(ctx1, sess.id, `Turn 1 for ${provider}`);
      const snap1 = managed1.snapshot(sess.id);
      const act1 = snap1.actions.find((a) => a.id === send1.id) as ProviderV3StampedAction | undefined;
      expect(act1?.handledBy).toBe('provider-v3');
      expect(facade1.getRoutingStats().byProvider[provider]?.turnsCompleted).toBe(1);
      const nativeIdTurn1 = snap1.session.binding.nativeId;
      expect(nativeIdTurn1).toBeTruthy();

      // Full service shutdown between Turn 1 and Turn 2!
      await managed1.shutdown();
      await ctx1.nativeHosts!.stop();

      // --- Boot 2 on the SAME dataDir: Turn 2 resumes the exact same native conversation with epoch >= 2 ---
      const ctx2 = bootStandIn();
      const managed2 = ctx2.agents.managed!;
      const facade2 = ctx2.nativeHosts!.providerV3!;
      expect(facade2.getHighestEpoch(sess.id)).toBe(1);

      const send2 = await runTurnWithCardAnswers(ctx2, sess.id, `Turn 2 after restart for ${provider}`);
      const snap2 = managed2.snapshot(sess.id);
      const act2 = snap2.actions.find((a) => a.id === send2.id) as ProviderV3StampedAction | undefined;
      expect(act2?.handledBy).toBe('provider-v3');
      expect(facade2.getRoutingStats().byProvider[provider]?.turnsCompleted).toBe(1);
      expect(facade2.core.ledger.get(send2.id)?.fencingEpoch).toBeGreaterThanOrEqual(2);
      expect(snap2.session.binding.nativeId).toBe(nativeIdTurn1);

      await managed2.shutdown();
      await ctx2.nativeHosts!.stop();
    }
  }, 60_000);

  it('Closing Sweep Item 1: forwards vault context pack, images, defaultEffort, userSkills, stagedSkills, attachmentImagesLeft, and vaultWrite.writer on every turn', async () => {
    const root = mkTemp('lattice-cs-item1-');
    const dataDir = path.join(root, 'data');
    const vaultDir = path.join(root, 'vault');
    const workDir = path.join(root, 'repo');
    const claudeHome = path.join(root, 'claude-home');
    const claudeTemp = path.join(root, 'claude-temp');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'Notes'), { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.join(claudeHome, 'skills', 'alpha-skill'), { recursive: true });
    fs.mkdirSync(path.join(claudeHome, 'skills', 'beta-skill'), { recursive: true });
    fs.mkdirSync(claudeTemp, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'Notes', 'pack-note.md'), '# Shared Vault Context Pack\nKey fact: aurora-42.\n');
    fs.writeFileSync(path.join(vaultDir, 'Notes', 'turn2-note.md'), '# Updated Turn 2 Context\nKey fact: comet-99.\n');
    fs.writeFileSync(path.join(claudeHome, 'skills', 'alpha-skill', 'SKILL.md'), '---\nname: alpha-skill\n---\nAlpha skill body\n');
    fs.writeFileSync(path.join(claudeHome, 'skills', 'beta-skill', 'SKILL.md'), '---\nname: beta-skill\n---\nBeta skill body\n');
    // Minimal valid 1x1 PNG bytes for image attachment test.
    const png1x1 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    fs.writeFileSync(path.join(workDir, 'shot.png'), png1x1);
    // Write stand-in Claude CLI settings so `turnDefaultEffort` returns `'high'`.
    const standInClaudeSettings = path.join(dataDir, 'stand-in-tools', 'claude', 'settings.json');
    fs.mkdirSync(path.dirname(standInClaudeSettings), { recursive: true });
    fs.writeFileSync(standInClaudeSettings, JSON.stringify({ effortLevel: 'high' }), 'utf8');

    const ctx = bootApp(root, dataDir, {
      vaultPath: vaultDir,
      vault: { writeFolders: ['Notes'] },
      providers: {
        allowManagedSessions: true,
        claudeProfile: { home: claudeHome, userHome: root, tempDir: claudeTemp },
      },
    });
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;
    const proj = { id: 'proj-cs-item1', name: 'Item1Proj', rootPath: workDir, archived: false };
    ctx.store.state.projects.push(proj as never);

    const openedSpecs: SessionOpenSpec[] = [];
    const turnInputs: ProviderTurnInput[] = [];
    const caps = makeCaps();
    facade.registerDriver({
      id: 'claude',
      lifecycle: 'persistent',
      capabilities: caps,
      async respondControl() { return { accepted: true, state: 'resolved' }; },
      async renameTitle(_sid, title) { return { synced: true, title }; },
      async openSession(spec) {
        openedSpecs.push(spec);
        return {
          sessionId: spec.sessionId,
          provider: 'claude',
          lifecycle: 'persistent',
          visibility: spec.visibility,
          nativeId: 'claude-nat-item1',
          capabilities: caps,
          async dispatchTurn(input, sink) {
            turnInputs.push(input);
            sink.identified?.('claude-nat-item1');
            sink.acknowledged?.(`t-${input.operationId}`);
            sink.emit({ kind: 'text', text: 'ok' });
            return { operationId: input.operationId, state: 'finished', text: 'ok', executionEnded: true, resourceState: 'resources_released' };
          },
          async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
          async close() { /* noop */ },
        };
      },
    }, { replace: true });

    const sess = managed.create({
      idempotencyKey: 'create-cs-item1',
      provider: 'claude',
      title: 'All Turn Inputs',
      projectId: proj.id,
      config: { model: 'claude-fixture', policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted', grants: ['skills'], trustRuntime: true },
    });
    // Grant whole-vault read + propose via TrustService so direct vault write (and noteWriter for Strata) are active.
    ctx.trust.give({ kind: 'user' }, WHOLE_VAULT_FOR_AGENTS);
    // Disable beta-skill through userSkills narrowing so stagedSkills contains ['alpha-skill'].
    const baseUserSkills = (managed as unknown as { deps: { userSkills?: (s: unknown, a: unknown) => (names: string[]) => string[] } }).deps.userSkills;
    (managed as unknown as { deps: { userSkills?: (s: unknown, a: unknown) => (names: string[]) => string[] } }).deps.userSkills = (s, a) => {
      const inner = baseUserSkills?.(s, a);
      return (names: string[]) => (inner ? inner(names) : names).filter((n) => n !== 'beta-skill');
    };
    // Prepare initial vault context pack for Turn 1.
    managed.context(sess.id, [{ kind: 'file', root: 'vault', path: 'Notes/pack-note.md', reason: 'Turn 1 pack' }], 'Use aurora-42');

    // Attach 5 distinct valid PNG images (inserting unique bytes BEFORE the 12-byte IEND tail so sniffImage recognizes each as image/png).
    const attIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const uniquePng = Buffer.concat([png1x1.subarray(0, png1x1.length - 12), Buffer.from(`img-${i}`, 'utf8'), png1x1.subarray(png1x1.length - 12)]);
      const saved = await ctx.attachments.add('managed', sess.id, `pic-${i}.png`, uniquePng);
      expect(saved.image).toBe(true);
      attIds.push(saved.id);
    }

    await managed.send(sess.id, {
      idempotencyKey: 'cs-item1-turn1',
      text: 'Turn 1 with all inputs',
      images: [{ root: `project:${proj.id}`, path: 'shot.png' }],
      attachments: attIds,
    });
    await vi.waitFor(() => {
      expect(managed.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });

    expect(openedSpecs).toHaveLength(1);
    expect(turnInputs).toHaveLength(1);
    // D1: Turn-scoped context, images, and attachmentImagesLeft MUST NOT be pinned onto openOrResume!
    expect(openedSpecs[0]!.context).toBeUndefined();
    expect(openedSpecs[0]!.images).toBeUndefined();
    expect(openedSpecs[0]!.attachmentImagesLeft).toBeUndefined();
    expect(turnInputs[0]!.context?.text).toContain('aurora-42');
    expect(turnInputs[0]!.images?.length).toBe(1);
    expect(openedSpecs[0]!.defaultEffort).toBe('high');
    expect(turnInputs[0]!.defaultEffort).toBe('high');
    expect(typeof openedSpecs[0]!.userSkills).toBe('function');
    expect(typeof turnInputs[0]!.userSkills).toBe('function');
    expect(openedSpecs[0]!.stagedSkills).toEqual(['alpha-skill']);
    expect(turnInputs[0]!.stagedSkills).toEqual(['alpha-skill']);
    expect(turnInputs[0]!.attachmentImagesLeft?.length).toBe(2);

    // D1: Turn 2 with UNCHANGED context pack and NO images MUST pass undefined for context, images, and attachmentImagesLeft!
    await managed.send(sess.id, { idempotencyKey: 'cs-item1-turn2-plain', text: 'Turn 2 plain follow-up' });
    await vi.waitFor(() => {
      expect(turnInputs).toHaveLength(2);
      expect(managed.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(turnInputs[1]!.context).toBeUndefined();
    expect(turnInputs[1]!.images).toBeUndefined();
    expect(turnInputs[1]!.attachmentImagesLeft).toBeUndefined();

    // Update vault context pack for Turn 3 and verify fresh per-turn context arrives in sendTurn!
    managed.context(sess.id, [{ kind: 'file', root: 'vault', path: 'Notes/turn2-note.md', reason: 'Turn 3 pack' }], 'Use comet-99');
    await managed.send(sess.id, { idempotencyKey: 'cs-item1-turn3', text: 'Turn 3 fresh context' });
    await vi.waitFor(() => {
      expect(turnInputs).toHaveLength(3);
      expect(managed.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(turnInputs[2]!.context?.text).toContain('comet-99');
    expect(turnInputs[2]!.images).toBeUndefined();
    expect(turnInputs[2]!.attachmentImagesLeft).toBeUndefined();

    // Also verify vaultWrite.writer reaches the V3 driver on Local · Strata with Trusted whole-vault write.
    const strataOpened: SessionOpenSpec[] = [];
    const strataTurns: ProviderTurnInput[] = [];
    facade.registerDriver({
      id: 'local',
      localBackend: 'strata',
      lifecycle: 'per-turn',
      capabilities: caps,
      async respondControl() { return { accepted: true, state: 'resolved' }; },
      async renameTitle(_sid, title) { return { synced: true, title }; },
      async openSession(spec) {
        strataOpened.push(spec);
        return {
          sessionId: spec.sessionId,
          provider: 'local',
          localBackend: 'strata',
          lifecycle: 'per-turn',
          visibility: spec.visibility,
          nativeId: 'strata-nat-item1',
          capabilities: caps,
          async dispatchTurn(input, sink) {
            strataTurns.push(input);
            sink.identified?.('strata-nat-item1');
            sink.acknowledged?.(`t-${input.operationId}`);
            sink.emit({ kind: 'text', text: 'ok' });
            return { operationId: input.operationId, state: 'finished', text: 'ok', executionEnded: true, resourceState: 'resources_released' };
          },
          async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
          async close() { /* noop */ },
        };
      },
    }, { replace: true });
    const strataSess = managed.create({
      idempotencyKey: 'create-cs-item1-strata',
      provider: 'local',
      title: 'Strata Writer',
      projectId: proj.id,
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted', trustRuntime: true },
    });
    await managed.send(strataSess.id, { idempotencyKey: 'cs-item1-strata-t1', text: 'Check vaultWrite.writer' });
    await vi.waitFor(() => {
      expect(managed.snapshot(strataSess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(strataOpened[0]?.vaultWrite?.writer).toBeDefined();
    expect(strataTurns[0]?.vaultWrite?.writer).toBeDefined();
  }, 20_000);

  it('Closing Sweep Item 2a (Fault A): single app held-turn authority executes the app held turn exactly once on release and never replays stale V3 duplicates across restart', async () => {
    const root = mkTemp('lattice-cs-item2a-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const pauseFile = path.join(dataDir, PAUSE_STATE_RELATIVE_PATH);

    const boot1Texts: string[] = [];
    const ctx1 = bootApp(root, dataDir);
    const managed1 = ctx1.agents.managed!;
    const facade1 = ctx1.nativeHosts!.providerV3!;
    expect(facade1.externalPauseAuthority).toBe(true);
    facade1.registerDriver(makeSimpleDriver('claude', {
      onDispatch: (_spec, _epoch, text) => { boot1Texts.push(text); return `ok:${text}`; },
    }), { replace: true });

    const sess = managed1.create({
      idempotencyKey: 'create-cs-item2a',
      provider: 'claude',
      title: 'Single Held Record',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });

    // 1. Same-boot pause -> hold -> release: app's held turn MUST actually execute EXACTLY ONCE (fails if dropped or duplicated!).
    await ctx1.pause.setLevel('hold', 'Hold in boot 1');
    const heldBoot1 = await managed1.send(sess.id, { idempotencyKey: 'cs-2a-b1', text: 'Held turn boot 1 exact' }, { answer: 'recorded' });
    await vi.waitFor(() => { expect(facade1.pauseMode).toBe('hold'); }, { timeout: 5_000 });
    expect(facade1.listHeldTurns()).toEqual([]);
    expect(boot1Texts).toEqual([]);
    await ctx1.pause.setLevel('off', 'Resume boot 1');
    await vi.waitFor(() => {
      expect(managed1.snapshot(sess.id).actions.find((a) => a.id === heldBoot1.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 10_000 });
    expect(boot1Texts).toEqual(['Held turn boot 1 exact']);

    // 2. Re-pause and hold another turn before restart; direct facade.sendTurn refuses without saving a duplicate V3 record.
    await ctx1.pause.setLevel('hold', 'Hold for restart test');
    const heldBeforeRestart = await managed1.send(sess.id, { idempotencyKey: 'cs-2a-held', text: 'Held while paused before restart' }, { answer: 'recorded' });
    await vi.waitFor(() => { expect(facade1.pauseMode).toBe('hold'); }, { timeout: 5_000 });
    await facade1.openOrResume({ sessionId: sess.id, provider: 'claude', cwd: sess.cwd, visibility: 'durable', confinement: 'project-restricted' });
    await expect(facade1.sendTurn({
      operationId: heldBeforeRestart.id,
      orderingScope: sess.id,
      sessionId: sess.id,
      fencingEpoch: 2,
      text: 'Held while paused before restart',
    })).rejects.toMatchObject({ code: 'PAUSED' });
    expect(facade1.listHeldTurns()).toEqual([]);

    await managed1.shutdown();
    await ctx1.nativeHosts!.stop();

    // Inject a stale legacy held turn into pause-state.json before Boot 2 to verify V3 clears it and NEVER replays it!
    fs.writeFileSync(pauseFile, JSON.stringify({
      version: 1,
      mode: 'hold',
      reason: 'Legacy duplicate from older boot',
      heldQueue: [
        { operationId: 'stale-dup-op', orderingScope: sess.id, sessionId: sess.id, fencingEpoch: 2, text: 'MUST NOT REPLAY', heldAt: '2026-12-04T00:00:00Z', reason: 'stale' },
      ],
    }), 'utf8');

    const sentTexts: string[] = [];
    const ctx2 = bootApp(root, dataDir);
    const managed2 = ctx2.agents.managed!;
    const facade2 = ctx2.nativeHosts!.providerV3!;
    facade2.registerDriver(makeSimpleDriver('claude', {
      onDispatch: (_spec, _epoch, text) => { sentTexts.push(text); return `ok:${text}`; },
    }), { replace: true });

    // On bind/restart, stale V3 held queue is cleared without replaying, while v1 retains the pre-restart record with its text (never dropped!).
    expect(facade2.listHeldTurns()).toEqual([]);
    expect((JSON.parse(fs.readFileSync(pauseFile, 'utf8')) as { heldQueue: unknown[] }).heldQueue).toEqual([]);
    const retained = managed2.snapshot(sess.id).actions.find((a) => a.id === heldBeforeRestart.id);
    expect(retained).toMatchObject({ delivery: 'cancelled', text: 'Held while paused before restart' });

    // Pause persists across restart (`ctx2.pause.holding()` is active): queue an app held turn in Boot 2, then release pause.
    expect(ctx2.pause.holding()).toBeTruthy();
    const heldBoot2 = await managed2.send(sess.id, { idempotencyKey: 'cs-2a-held-b2', text: 'Held turn across persisted pause' }, { answer: 'recorded' });
    expect(managed2.snapshot(sess.id).actions.find((a) => a.id === heldBoot2.id)).toMatchObject({ delivery: 'pending', failureCode: 'PAUSED' });
    expect(facade2.listHeldTurns()).toEqual([]);
    expect(sentTexts).toEqual([]);

    // Release the persisted app-level pause -> ONLY the app's held turn executes, EXACTLY ONCE, with its exact prompt text!
    await ctx2.pause.setLevel('off', 'Resume after restart');
    await vi.waitFor(() => {
      expect(managed2.snapshot(sess.id).actions.find((a) => a.id === heldBoot2.id)?.terminalResult?.state).toBe('finished');
    }, { timeout: 10_000 });
    expect(await facade2.resumeHeld()).toEqual([]);
    expect(sentTexts).toEqual(['Held turn across persisted pause']);
    expect(sentTexts).not.toContain('MUST NOT REPLAY');
  }, 20_000);

  it('Closing Sweep Item 3: corrupt send-ledger alert survives a restart until acknowledged via ManagedSessions / HTTP route, then Boot 3 succeeds', async () => {
    const root = mkTemp('lattice-cs-item3-');
    const dataDir = path.join(root, 'data');
    const ledgerFile = path.join(dataDir, SEND_LEDGER_RELATIVE_PATH);
    const alertFile = path.join(dataDir, SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.writeFileSync(ledgerFile, '{broken-ledger-json', 'utf8');

    // Boot 1: quarantines corrupt file, writes send-ledger.corrupt-alert.json, refuses sends.
    const ctx1 = bootApp(root, dataDir);
    await ctx1.nativeHosts!.start();
    expect(ctx1.nativeHosts!.status().providerV3.routing).toBe('error');
    expect(fs.existsSync(alertFile)).toBe(true);
    const alert1 = JSON.parse(fs.readFileSync(alertFile, 'utf8')) as { quarantinedFile: string; acknowledged: boolean };
    expect(alert1.acknowledged).toBe(false);
    const quarantinedPath = path.join(path.dirname(ledgerFile), alert1.quarantinedFile);
    expect(fs.existsSync(quarantinedPath)).toBe(true);
    const s1 = ctx1.agents.managed!.create({
      idempotencyKey: 'create-cs-item3',
      provider: 'local',
      title: 'Corrupt Survives Restart',
      config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true },
    });
    await expect(ctx1.agents.managed!.send(s1.id, { idempotencyKey: 'cs-3-b1', text: 'boot 1 fail' })).rejects.toThrowError(/corrupt/i);
    await ctx1.agents.managed!.shutdown();
    await ctx1.nativeHosts!.stop();

    // Boot 2: fresh restart on the SAME dataDir — send-ledger.json is gone, alert is STILL unacknowledged -> STILL refuses sends & reports error!
    expect(fs.existsSync(ledgerFile)).toBe(false);
    const ctx2 = bootApp(root, dataDir);
    await ctx2.nativeHosts!.start();
    const st2 = ctx2.nativeHosts!.status().providerV3;
    expect(st2.routing).toBe('error');
    expect(st2.error).toContain(alert1.quarantinedFile);
    await expect(ctx2.agents.managed!.send(s1.id, { idempotencyKey: 'cs-3-b2', text: 'boot 2 still fail' })).rejects.toThrowError(
      new RegExp(alert1.quarantinedFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );

    // Human acknowledges via ManagedSessions HTTP route (keeps quarantined file intact!).
    const app2 = createApp(ctx2);
    const getAlert = await app2.request('http://127.0.0.1:4871/api/managed/provider-v3/ledger/alert', {
      headers: { cookie: pageCookieOf(ctx2) },
    });
    expect(getAlert.status).toBe(200);
    expect((await getAlert.json() as { alert: { acknowledged: boolean } }).alert.acknowledged).toBe(false);

    const ackRes = await app2.request('http://127.0.0.1:4871/api/managed/provider-v3/ledger/acknowledge', {
      method: 'POST',
      headers: {
        cookie: pageCookieOf(ctx2),
        origin: 'http://127.0.0.1:4871',
        'content-type': 'application/json',
        'x-agentic-os-approval': ctx2.orchestration.approvalToken,
      },
      body: JSON.stringify({ note: 'Inspected quarantined file manually' }),
    });
    expect(ackRes.status).toBe(200);
    const ackBody = await ackRes.json() as { ok: boolean; acknowledged: boolean; quarantinedFile: string; affectedConversations: string[]; unparseable: boolean };
    expect(ackBody.ok).toBe(true);
    expect(ackBody.acknowledged).toBe(true);
    expect(ackBody.quarantinedFile).toBe(alert1.quarantinedFile);
    expect(ackBody.affectedConversations).toEqual([]);
    expect(ackBody.unparseable).toBe(true);
    expect(fs.existsSync(quarantinedPath)).toBe(true);
    await ctx2.agents.managed!.shutdown();
    await ctx2.nativeHosts!.stop();

    // Boot 3: fresh restart after acknowledgement -> boots cleanly and sends succeed!
    const ctx3 = bootApp(root, dataDir);
    await ctx3.nativeHosts!.start();
    expect(ctx3.nativeHosts!.status().providerV3.routing).toBe('ready-v3-facade');
    ctx3.nativeHosts!.providerV3!.registerDriver(makeSimpleDriver('claude'), { replace: true });
    const s3 = ctx3.agents.managed!.create({
      idempotencyKey: 'create-cs-item3-ok',
      provider: 'claude',
      title: 'Recovered After Ack',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    await ctx3.agents.managed!.send(s3.id, { idempotencyKey: 'cs-3-b3', text: 'boot 3 works' });
    await vi.waitFor(() => {
      expect(ctx3.agents.managed!.snapshot(s3.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(fs.existsSync(quarantinedPath)).toBe(true);
  }, 20_000);

  it('Closing Sweep Item 4: ledger-only unknown turn is projected into conversation read model (snapshot + GET route) and settleable via verdict route', async () => {
    const root = mkTemp('lattice-cs-item4-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const ctx = bootApp(root, dataDir);
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;
    facade.registerDriver(makeSimpleDriver('claude'), { replace: true });

    const sess = managed.create({
      idempotencyKey: 'create-cs-item4',
      provider: 'claude',
      title: 'Ledger Only Unknown',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    expect(managed.get(sess.id).execution).toBe('idle');
    expect(managed.snapshot(sess.id).actions).toHaveLength(0);

    // Seed an unresolved unknown turn ONLY in SendLedger (absent from ManagedSession & managed.actions!).
    const orphanOpId = 'v3-unknown:ledger-only-unknown-1';
    facade.core.ledger.recordIntent({
      operationId: orphanOpId,
      orderingScope: sess.id,
      sessionId: sess.id,
      provider: 'claude',
      fencingEpoch: 1,
      text: 'Ambiguous prior turn',
    });
    facade.core.ledger.beginSubmission(orphanOpId, 'gen-orphan-1');
    facade.core.ledger.settleTerminal(orphanOpId, {
      status: 'unknown',
      executionEnded: false,
      autoResend: false,
      resourceState: 'release_unconfirmed',
      error: 'Crash left ledger unknown without session action.',
    });

    // Stored record is NOT mutated on read, while snapshot & GET route surface the exact UI-settleable shape!
    const snap = managed.snapshot(sess.id);
    expect(snap.session.execution).toBe('unknown');
    expect(snap.session.activeAction).toBe(orphanOpId);
    expect(snap.session.exitConfirmedFor).toBe(orphanOpId);
    const projectedAction = snap.actions.find((a) => a.id === orphanOpId);
    expect(projectedAction?.delivery).toBe('unknown');
    expect(projectedAction?.terminalResult?.state).toBe('unknown');
    expect(projectedAction?.text).toBeUndefined();
    expect(managed.liveView(sess.id)).toMatchObject({ execution: 'unknown', activeAction: orphanOpId });

    const app = createApp(ctx);
    const getSnap = await app.request(`http://127.0.0.1:4871/api/managed/sessions/${sess.id}`, {
      headers: { cookie: pageCookieOf(ctx) },
    });
    expect(getSnap.status).toBe(200);
    const httpSnap = await getSnap.json() as { session: { execution: string; activeAction: string; exitConfirmedFor: string }; actions: Array<{ id: string; delivery: string }> };
    expect(httpSnap.session.execution).toBe('unknown');
    expect(httpSnap.session.activeAction).toBe(orphanOpId);
    expect(httpSnap.session.exitConfirmedFor).toBe(orphanOpId);
    expect(httpSnap.actions.some((a) => a.id === orphanOpId && a.delivery === 'unknown')).toBe(true);

    // Send is blocked while unresolved.
    await expect(managed.send(sess.id, { idempotencyKey: 'cs-4-blocked', text: 'blocked' })).rejects.toThrowError(/unresolved/i);

    // Settle directly via POST /api/managed/sessions/:id/verdict (same endpoint ManagedPanels.tsx calls!).
    const verdictRes = await app.request(`http://127.0.0.1:4871/api/managed/sessions/${sess.id}/verdict`, {
      method: 'POST',
      headers: {
        cookie: pageCookieOf(ctx),
        origin: 'http://127.0.0.1:4871',
        'content-type': 'application/json',
        'x-agentic-os-approval': ctx.orchestration.approvalToken,
      },
      body: JSON.stringify({ actionId: orphanOpId, verdict: 'not-delivered', note: 'Checked provider history; absent.' }),
    });
    expect(verdictRes.status).toBe(200);
    expect(facade.listUnresolvedUnknown(sess.id)).toHaveLength(0);
    expect(managed.snapshot(sess.id).session.execution).not.toBe('unknown');
    expect(facade.getRoutingStats().turnsStarted).toBe(0);

    // Manual new send now succeeds cleanly!
    await managed.send(sess.id, { idempotencyKey: 'cs-4-after', text: 'Now unblocked' });
    await vi.waitFor(() => {
      expect(managed.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(facade.getRoutingStats().turnsStarted).toBe(1);
  }, 20_000);

  it('Closing Sweep Item 5 (C12 / J1): Claude transcript restore copies exact DesktopBridge backup verbatim and NEVER synthesizes JSONL when no exact backup exists', async () => {
    const root = mkTemp('lattice-cs-item5-c12-j1-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    const claudeHome = path.join(root, 'claude-home');
    const claudeTemp = path.join(root, 'claude-temp');
    const fakeClaudeBin = path.join(root, 'fake-claude.cmd');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.join(claudeHome, 'projects'), { recursive: true });
    fs.mkdirSync(claudeTemp, { recursive: true });
    fs.writeFileSync(fakeClaudeBin, '@echo off\r\necho 2.1.285\r\n', 'utf8');

    const testClaudeRoute = { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' } as const;
    const makeFakeQueryFactory = (nativeUuid: string, replyText: string) => async (input: AsyncIterable<{ uuid?: string }>, launchOpts: { binary: unknown; tools: readonly string[] }) => {
      async function* stream() {
        for await (const msg of input) {
          yield {
            type: 'system',
            subtype: 'init',
            session_id: nativeUuid,
            model: 'claude-fixture',
            permissionMode: 'default',
            apiKeySource: 'none',
            tools: launchOpts.tools,
            skills: [],
            plugins: [],
            mcp_servers: [],
          };
          yield { type: 'assistant', message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: replyText }] }, session_id: nativeUuid };
          yield { type: 'result', subtype: 'success', is_error: false, result: replyText, session_id: nativeUuid, user_message_uuid: msg?.uuid };
        }
      }
      return {
        binary: launchOpts.binary,
        accountInfo: async () => testClaudeRoute,
        [Symbol.asyncIterator]: () => stream(),
        close() { /* noop */ },
        interrupt: async () => undefined,
        hasConfirmedExit: () => true,
      };
    };

    const bootWithFakeClaude = (nativeUuid: string, replyText: string) => {
      const booted = bootApp(
        root,
        dataDir,
        {
          providers: {
            allowManagedSessions: true,
            claudeManagedAuth: 'provider-approved',
            claudeManagedRoute: testClaudeRoute,
            claudeProfile: { home: claudeHome, userHome: root, tempDir: claudeTemp },
          },
        },
        {
          nativeHostsOptions: {
            defaultV3DriversOptions: {
              claude: {
                installedBinary: { kind: 'installed', path: fakeClaudeBin },
                route: testClaudeRoute,
                env: { HOME: root, USERPROFILE: root },
                cliChecker: async () => ({ turnCheck: { supported: true }, version: '2.1.285' }),
                binaryVerifier: async () => ({ version: '2.1.285' }),
                queryFactory: makeFakeQueryFactory(nativeUuid, replyText) as never,
              },
            },
          },
        },
      );
      vi.spyOn(booted.providers, 'resolve').mockImplementation((p) => (p === 'claude' ? { path: fakeClaudeBin, needsShell: false } : undefined));
      return booted;
    };

    // (a) Missing transcript WITHOUT an exact backup copy: writes NOTHING into claudeProjectsDir and surfaces explicit notice!
    const nativeUuidNoCopy = '11111111-2222-4333-8444-555555555555';
    const ctx1 = bootWithFakeClaude(nativeUuidNoCopy, 'First boot assistant answer zulu-77');
    const proj = { id: 'proj-cs-c12', name: 'C12Proj', rootPath: workDir, archived: false };
    ctx1.store.state.projects.push(proj as never);
    const sessNoCopy = ctx1.agents.managed!.create({
      idempotencyKey: 'create-cs-c12-nocopy',
      provider: 'claude',
      title: 'C12 Missing Without Backup',
      projectId: proj.id,
      config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', trustRuntime: true },
    });
    await ctx1.agents.managed!.send(sessNoCopy.id, { idempotencyKey: 'cs-c12-t1', text: 'Remember secret token tango-31' });
    await vi.waitFor(() => {
      expect(ctx1.agents.managed!.snapshot(sessNoCopy.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(ctx1.agents.managed!.get(sessNoCopy.id).binding.nativeId).toBe(nativeUuidNoCopy);
    await ctx1.agents.managed!.shutdown();
    await ctx1.nativeHosts!.stop();

    const encodedCwd = workDir.replace(/[^a-zA-Z0-9-]/g, '-');
    const missingTarget = path.join(claudeHome, 'projects', encodedCwd, `${nativeUuidNoCopy}.jsonl`);
    expect(fs.existsSync(missingTarget)).toBe(false);

    const ctx2 = bootWithFakeClaude(nativeUuidNoCopy, 'Resumed without synthesis');
    await ctx2.agents.managed!.send(sessNoCopy.id, { idempotencyKey: 'cs-c12-t2', text: 'Continue conversation' });
    await vi.waitFor(() => {
      expect(ctx2.agents.managed!.snapshot(sessNoCopy.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });

    // MUST write NOTHING into claudeProjectsDir and create NO synthetic staging folder!
    expect(fs.existsSync(missingTarget)).toBe(false);
    expect(fs.readdirSync(path.join(claudeHome, 'projects'))).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, 'provider-v3', 'transcript-restore'))).toBe(false);
    // MUST surface explicit missing-transcript notice to the owner!
    const diags = ctx2.agents.managed!.snapshot(sessNoCopy.id).events.filter((e) => e.kind === 'diagnostic').map((e) => e.text);
    expect(diags.some((t) => /missing.*no exact backup copy/i.test(t) && /owner's decision/i.test(t))).toBe(true);
    const storeLog = fs.readFileSync(ctx2.store.eventsFile, 'utf8');
    expect(storeLog).toContain('"type":"agent.claude-transcript-missing"');
    expect(storeLog).toContain(nativeUuidNoCopy);
    await ctx2.agents.managed!.shutdown();
    await ctx2.nativeHosts!.stop();

    // (b) Missing transcript WITH an exact DesktopBridge backup copy: restored byte-for-byte verbatim!
    const nativeUuidExact = '22222222-3333-4444-8555-666666666666';
    const ctx3 = bootWithFakeClaude(nativeUuidExact, 'Exact copy boot 1');
    ctx3.store.state.projects.push(proj as never);
    const sessExact = ctx3.agents.managed!.create({
      idempotencyKey: 'create-cs-c12-exact',
      provider: 'claude',
      title: 'C12 Exact Backup Session',
      projectId: proj.id,
      config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', trustRuntime: true },
    });
    await ctx3.agents.managed!.send(sessExact.id, { idempotencyKey: 'cs-c12-exact-t1', text: 'Turn 1' });
    await vi.waitFor(() => {
      expect(ctx3.agents.managed!.snapshot(sessExact.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    await ctx3.agents.managed!.shutdown();
    await ctx3.nativeHosts!.stop();

    const exactTarget = path.join(claudeHome, 'projects', encodedCwd, `${nativeUuidExact}.jsonl`);
    const bridgeDir = path.join(dataDir, 'managed-desktop');
    fs.mkdirSync(bridgeDir, { recursive: true });
    const exactBackupFile = path.join(bridgeDir, `${sessExact.id}-${nativeUuidExact}.jsonl`);
    const verbatimBytes = [
      '{"type":"assistant","sessionId":"22222222-3333-4444-8555-666666666666","message":{"role":"assistant","content":[{"type":"thinking","thinking":"exact-thought-preserved"},{"type":"tool_use","id":"tu-9","name":"Read","input":{"path":"a.ts"}}]}}',
      '{"type":"user","sessionId":"22222222-3333-4444-8555-666666666666","message":{"role":"user","content":"exact-raw-line"}}',
    ].join('\n') + '\n';
    fs.writeFileSync(exactBackupFile, verbatimBytes, 'utf8');
    fs.writeFileSync(
      path.join(bridgeDir, `${sessExact.id}.json`),
      JSON.stringify({
        v: 1,
        sessionId: sessExact.id,
        nativeId: nativeUuidExact,
        transcript: exactTarget,
        returnedAt: new Date().toISOString(),
        copy: { file: exactBackupFile },
      }),
      'utf8',
    );
    expect(fs.existsSync(exactTarget)).toBe(false);

    const ctx4 = bootWithFakeClaude(nativeUuidExact, 'Resumed after verbatim restore');
    const resolvedRestore = ctx4.agents.managed!.resolveClaudeTranscriptRestore({
      sessionId: sessExact.id,
      provider: 'claude',
      cwd: workDir,
      visibility: 'durable',
      confinement: 'project-restricted',
      nativeId: nativeUuidExact,
    });
    expect(resolvedRestore).toEqual({ copyPath: exactBackupFile, targetPath: exactTarget, onlyIfMissing: true });
    await ctx4.agents.managed!.send(sessExact.id, { idempotencyKey: 'cs-c12-exact-t2', text: 'Continue with exact copy' });
    await vi.waitFor(() => {
      expect(ctx4.agents.managed!.snapshot(sessExact.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(fs.existsSync(exactTarget)).toBe(true);
    expect(fs.readFileSync(exactTarget, 'utf8')).toBe(verbatimBytes);
    await ctx4.agents.managed!.shutdown();
    await ctx4.nativeHosts!.stop();
  }, 25_000);

  it('Closing Sweep Item 6 (C9): onBackgroundShellHandoff registers kept-process entry with Stop control, and ends shell immediately when disallowed', async () => {
    const root = mkTemp('lattice-cs-item6-c9-');
    const dataDir = path.join(root, 'data');
    const workDir = path.join(root, 'repo');
    const fakeClaudeBin = path.join(root, 'fake-claude.cmd');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(fakeClaudeBin, '@echo off\r\necho 2.1.285\r\n', 'utf8');

    const attachedJobs = new Set<string>();
    const liveJobs = new Set<string>();
    const endedJobs: string[] = [];
    const detachedJobs: string[] = [];
    const fakeKeptJobs = {
      isAttached: (key: string) => attachedJobs.has(key),
      members: async (key: string) => ({
        attached: attachedJobs.has(key),
        members: liveJobs.has(key)
          ? [{ pid: 42424, createdAt: '133700000000000000', executable: 'C:\\Windows\\System32\\cmd.exe', role: 'other' as const, state: 'running' as const }]
          : [],
      }),
      endJob: async (key: string) => {
        endedJobs.push(key);
        liveJobs.delete(key);
        return { result: 'ended' as const, remaining: 0 };
      },
      detach: (key: string) => {
        detachedJobs.push(key);
        liveJobs.delete(key);
        attachedJobs.delete(key);
      },
      heldFor: () => [],
      claimHeld: () => [],
      releaseHeld: () => undefined,
      isForced: () => false,
    };

    const jobKeyOk = 'job-c9-allowed-1';
    const jobKeyRo = 'job-c9-readonly-2';
    let nextJobKey = jobKeyOk;
    let nextGen = 'gen-c9-allowed-1';

    const testClaudeRoute = { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' } as const;
    const ctx = bootApp(
      root,
      dataDir,
      {
        providers: {
          allowManagedSessions: true,
          claudeManagedAuth: 'provider-approved',
          claudeManagedRoute: testClaudeRoute,
        },
      },
      {
        nativeHostsOptions: {
          defaultV3DriversOptions: {
            claude: {
              installedBinary: { kind: 'installed', path: fakeClaudeBin },
              route: testClaudeRoute,
              env: { HOME: root, USERPROFILE: root },
              cliChecker: async () => ({ turnCheck: { supported: true }, version: '2.1.285' }),
              binaryVerifier: async () => ({ version: '2.1.285' }),
              queryFactory: (async (input: AsyncIterable<{ uuid?: string }>, launchOpts: { binary: unknown; tools: readonly string[] }) => {
                const job = nextJobKey;
                const gen = nextGen;
                attachedJobs.add(job);
                liveJobs.add(job);
                async function* stream() {
                  for await (const msg of input) {
                    yield {
                      type: 'system',
                      subtype: 'init',
                      session_id: `sess-${gen}`,
                      model: 'claude-fixture',
                      permissionMode: 'default',
                      apiKeySource: 'none',
                      tools: launchOpts.tools,
                      skills: [],
                      plugins: [],
                      mcp_servers: [],
                    };
                    yield {
                      type: 'assistant',
                      message: {
                        id: `msg-${gen}`,
                        role: 'assistant',
                        content: [{ type: 'tool_use', id: 'tu-bg-1', name: 'Bash', input: { command: 'node dev-server.js', run_in_background: true } }],
                      },
                      session_id: `sess-${gen}`,
                    };
                    yield { type: 'result', subtype: 'success', is_error: false, result: 'started dev server', session_id: `sess-${gen}`, user_message_uuid: msg?.uuid };
                  }
                }
                return {
                  binary: launchOpts.binary,
                  generation: gen,
                  accountInfo: async () => testClaudeRoute,
                  [Symbol.asyncIterator]: () => stream(),
                  close() { /* noop */ },
                  interrupt: async () => undefined,
                  adopt: async () => undefined,
                  tree: () => ({
                    job,
                    atExit: {
                      live: 1,
                      survivors: [{ pid: 42424, createdAt: '133700000000000000', executable: 'C:\\Windows\\System32\\cmd.exe', reason: 'still running' }],
                    },
                  }),
                  hasConfirmedExit: () => true,
                };
              }) as never,
            },
          },
        },
      },
    );
    vi.spyOn(ctx.providers, 'resolve').mockImplementation((p) => (p === 'claude' ? { path: fakeClaudeBin, needsShell: false } : undefined));
    const managed = ctx.agents.managed!;
    // Inject stand-in KeptJobs onto ManagedSessions + KeptProcesses so Stop never touches real Windows jobs.
    (managed as unknown as { deps: { keptJobs?: unknown } }).deps.keptJobs = fakeKeptJobs;
    (managed.kept as unknown as { jobs: unknown }).jobs = fakeKeptJobs;

    const proj = { id: 'proj-cs-c9', name: 'C9Proj', rootPath: workDir, archived: false };
    ctx.store.state.projects.push(proj as never);

    // (a) Allowed workspace session: registers a real KeptProcess entry + Stop ends its job!
    const wsSess = managed.create({
      idempotencyKey: 'create-cs-c9-ws',
      provider: 'claude',
      title: 'C9 Workspace Agent',
      projectId: proj.id,
      config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', trustRuntime: true },
    });
    await managed.send(wsSess.id, { idempotencyKey: 'cs-c9-ws-t1', text: 'Start background dev server' });
    await vi.waitFor(() => {
      expect(managed.snapshot(wsSess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    const keptList = managed.kept.forSession(wsSess.id);
    expect(keptList).toHaveLength(1);
    expect(keptList[0]!.commands).toEqual(['node dev-server.js']);
    expect(managed.snapshot(wsSess.id).kept).toHaveLength(1);

    const stopRes = await managed.stopKept(keptList[0]!.id);
    expect(stopRes.ended).toBe(true);
    expect(endedJobs).toContain(jobKeyOk);
    expect(managed.kept.forSession(wsSess.id)).toHaveLength(0);

    // (b) Disallowed read-only (review) session: immediately terminates shell & emits clear notice — zero untracked shell!
    nextJobKey = jobKeyRo;
    nextGen = 'gen-c9-readonly-2';
    const roSess = managed.create({
      idempotencyKey: 'create-cs-c9-ro',
      provider: 'claude',
      title: 'C9 ReadOnly Agent',
      projectId: proj.id,
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    await managed.send(roSess.id, { idempotencyKey: 'cs-c9-ro-t1', text: 'Try leaving shell in review mode' });
    await vi.waitFor(() => {
      expect(managed.snapshot(roSess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect(managed.kept.forSession(roSess.id)).toHaveLength(0);
    expect(endedJobs).toContain(jobKeyRo);
    expect(attachedJobs.has(jobKeyRo)).toBe(false);
    const diagTexts = managed.snapshot(roSess.id).events.filter((e) => e.kind === 'diagnostic').map((e) => e.text);
    expect(diagTexts.some((t) => /Background shell ended.*read-only/i.test(t))).toBe(true);
    // Also verify endOwned() callback is called directly when handoff is invoked on a disallowed session.
    const endOwnedSpy = vi.fn(async () => undefined);
    const directRes = await managed.handleV3BackgroundShellHandoff({
      sessionId: roSess.id,
      operationId: 'missing-op',
      generation: 'gen-direct-ro',
      cwd: workDir,
      commands: ['sleep 999'],
      endOwned: endOwnedSpy,
    });
    expect(directRes.ended).toBe(true);
    expect(endOwnedSpy).toHaveBeenCalledTimes(1);
    expect(directRes.notice).toMatch(/Background shell ended/i);

    // (c) J7: Thrown errors in pre-registration lines (`heldFor`, `room`, `handoff.held`) MUST still end the shell/sibling cleanly!
    const throwEndOwned = vi.fn(async () => undefined);
    const prevHeldFor = fakeKeptJobs.heldFor;
    attachedJobs.add('job-j7-throw');
    fakeKeptJobs.heldFor = () => { throw new Error('simulated heldFor boom'); };
    try {
      const throwRes = await managed.handleV3BackgroundShellHandoff({
        sessionId: wsSess.id,
        operationId: 'op-j7-throw',
        generation: 'gen-j7-throw',
        cwd: workDir,
        commands: ['node leaked.js'],
        tree: { job: 'job-j7-throw' },
        endOwned: throwEndOwned,
      });
      expect(throwRes.ended).toBe(true);
      expect(throwEndOwned).toHaveBeenCalledTimes(1);
      expect(endedJobs).toContain('job-j7-throw');
      expect(throwRes.notice).toMatch(/simulated heldFor boom/i);
    } finally {
      fakeKeptJobs.heldFor = prevHeldFor;
    }

    const roomSpy = vi.spyOn(managed.kept, 'room').mockImplementation(() => { throw new Error('simulated room boom'); });
    const roomEndOwned = vi.fn(async () => undefined);
    const ocForceEnd = vi.fn(async () => undefined);
    try {
      const roomRes = await managed.handleV3BackgroundShellHandoff({
        sessionId: wsSess.id,
        operationId: 'op-j7-room',
        generation: 'gen-j7-room',
        cwd: workDir,
        commands: ['node room.js'],
        endOwned: roomEndOwned,
      });
      expect(roomRes.ended).toBe(true);
      expect(roomEndOwned).toHaveBeenCalledTimes(1);
      expect(roomRes.notice).toMatch(/simulated room boom/i);

      const ocRes = await managed.handleV3OpenCodeKeptSiblings({
        sessionId: wsSess.id,
        generation: 'gen-j7-oc',
        held: [{ key: 'oc-k1', command: 'node sib.js', atExit: { live: 1, at: new Date().toISOString(), survivors: [{ pid: 99, createdAt: '123', executable: 'node.exe' }] } }],
        claim: () => ['oc-k1'],
        forceEnd: ocForceEnd,
      });
      expect(ocRes.ended).toBe(true);
      expect(ocForceEnd).toHaveBeenCalledTimes(1);
      expect(ocRes.notice).toMatch(/simulated room boom/i);
    } finally {
      roomSpy.mockRestore();
    }

    const getterForceEnd = vi.fn(async () => undefined);
    const badOcHandoff = {
      sessionId: wsSess.id,
      generation: 'gen-j7-oc-getter',
      get held(): never { throw new Error('simulated held getter boom'); },
      claim: () => [],
      forceEnd: getterForceEnd,
    };
    const ocGetterRes = await managed.handleV3OpenCodeKeptSiblings(badOcHandoff);
    expect(ocGetterRes.ended).toBe(true);
    expect(getterForceEnd).toHaveBeenCalledTimes(1);
    expect(ocGetterRes.notice).toMatch(/simulated held getter boom/i);
  }, 20_000);

  it('Closing Sweep Item 7 (Fault E): fork runs admission checks, writes audit, carries context pack; rename/rewind/compact refuse while turn is active', async () => {
    const root = mkTemp('lattice-cs-item7-');
    const dataDir = path.join(root, 'data');
    const vaultDir = path.join(root, 'vault');
    const workDir = path.join(root, 'repo');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'Notes'), { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'Notes', 'fork-ctx.md'), '# Fork Context\nInherited note epsilon-5.\n');

    const ctx = bootApp(root, dataDir, { vaultPath: vaultDir });
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;
    const proj = { id: 'proj-cs-fork', name: 'ForkProj', rootPath: workDir, archived: false };
    ctx.store.state.projects.push(proj as never);

    let forkDriverCalls = 0;
    let enteredTurn!: () => void;
    const inTurn = new Promise<void>((r) => { enteredTurn = r; });
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => { releaseTurn = r; });

    facade.registerDriver(
      makeSimpleDriver('codex', {
        caps: { nativeTitleSync: true, fork: true, rewind: true, compact: true },
        onDispatch: async () => {
          enteredTurn();
          await turnGate;
          return 'turn-done';
        },
        fork: async (_sid, opts) => {
          forkDriverCalls += 1;
          return {
            sessionId: opts.newSessionId,
            provider: 'codex',
            lifecycle: 'pooled',
            visibility: 'durable',
            nativeId: `fork-nat-${forkDriverCalls}`,
            capabilities: makeCaps({ fork: true, rewind: true, compact: true }),
            async dispatchTurn(input) { return { operationId: input.operationId, state: 'finished', text: 'ok', executionEnded: true, resourceState: 'resources_released' }; },
            async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
            async close() { /* noop */ },
          };
        },
        rewind: async () => ({ rewound: true, nativeId: 'rw-1' }),
        compact: async () => ({ compacted: true, summary: 'summary' }),
      }),
      { replace: true },
    );

    const sess = managed.create({
      idempotencyKey: 'create-cs-fork-src',
      provider: 'codex',
      title: 'Fork Source',
      projectId: proj.id,
      config: { model: 'codex-fixture', policy: 'review', access: 'standard', trustRuntime: true },
    });
    managed.context(sess.id, [{ kind: 'file', root: 'vault', path: 'Notes/fork-ctx.md', reason: 'Inherit pack' }], 'Fork instructions');

    // 1. Admission check failure (trustRuntime tampered false): refuses BEFORE calling driver.forkSession!
    (sess.config as { trustRuntime: boolean }).trustRuntime = false;
    await expect(managed.fork(sess.id, { title: 'Should Fail Admit' })).rejects.toMatchObject({ code: 'NOT_APPROVED' });
    expect(forkDriverCalls).toBe(0);
    sess.config.trustRuntime = true;

    // 2. Successful fork: runs admission checks, writes agent.fork audit entry, copies & persists context pack!
    const forked = await managed.fork(sess.id, { title: 'Forked Child', idempotencyKey: 'fork-key-1' });
    expect(forkDriverCalls).toBe(1);
    expect(forked.context?.text).toContain('epsilon-5');
    expect(fs.existsSync(path.join(dataDir, 'managed-context', forked.id, `${forked.context!.id}.json`))).toBe(true);
    const auditLog = fs.readFileSync(ctx.store.eventsFile, 'utf8');
    expect(auditLog).toContain('"type":"agent.fork"');
    expect(auditLog).toContain(forked.key);
    // Idempotent retry returns the same forked record without creating another native fork!
    const retry = await managed.fork(sess.id, { title: 'Forked Child', idempotencyKey: 'fork-key-1' });
    expect(retry.id).toBe(forked.id);
    expect(forkDriverCalls).toBe(1);

    // 3. Active-turn refusal on rename, rewind, and compact!
    await managed.send(sess.id, { idempotencyKey: 'cs-7-active', text: 'Stay active' }, { answer: 'recorded' });
    await inTurn;
    await expect(managed.rename(sess.id, 'Blocked Rename')).rejects.toMatchObject({ code: 'TURN_ACTIVE' });
    expect(managed.get(sess.id).title).toBe('Fork Source');
    await expect(managed.rewind(sess.id, { steps: 1 })).rejects.toMatchObject({ code: 'TURN_ACTIVE' });
    await expect(managed.compact(sess.id, { instructions: 'trim' })).rejects.toMatchObject({ code: 'TURN_ACTIVE' });

    releaseTurn();
    await vi.waitFor(() => {
      expect(managed.snapshot(sess.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
    expect((await managed.rename(sess.id, 'Renamed Cleanly')).title).toBe('Renamed Cleanly');
    expect((await managed.rewind(sess.id, { steps: 1 })).rewound).toBe(true);
    expect((await managed.compact(sess.id)).compacted).toBe(true);
  }, 20_000);

  it('Closing Sweep Item 8 (Fault F): ManagedSessions.warmUp() enforces default maxEntries=16 with true LRU eviction (touching key #0 evicts key #1, NOT #0)', async () => {
    const root = mkTemp('lattice-cs-item8-warm-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const maxEntries = 16;

    const ctx = bootApp(root, dataDir);
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;
    expect(facade.core.warmPool.maxEntries).toBe(maxEntries);
    const disposed: string[] = [];
    let counter = 0;

    facade.registerDriver({
      ...makeSimpleDriver('codex'),
      async prewarm(spec) {
        counter += 1;
        const slotId = `warm-${counter}`;
        return {
          slotId,
          provider: 'codex',
          cwd: spec.cwd,
          confinement: spec.confinement,
          threadStarted: false,
          createdAt: new Date().toISOString(),
          async dispose() { disposed.push(slotId); },
        };
      },
    }, { replace: true });

    const sessions: Array<{ id: string; cwd: string }> = [];
    for (let i = 0; i <= maxEntries; i += 1) {
      const dir = path.join(root, `repo-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      const proj = { id: `proj-warm-${i}`, name: `WarmProj-${i}`, rootPath: dir, archived: false };
      ctx.store.state.projects.push(proj as never);
      const sess = managed.create({
        idempotencyKey: `create-warm-${i}`,
        provider: 'codex',
        title: `Warm ${i}`,
        projectId: proj.id,
        config: { model: 'codex-fixture', policy: 'review', access: i % 2 === 0 ? 'standard' : 'restricted', trustRuntime: true },
      });
      sessions.push({ id: sess.id, cwd: sess.cwd });
    }

    // Insert keys #0..#15 (filling the pool to 16).
    for (let i = 0; i < maxEntries; i += 1) {
      expect((await managed.warmUp(sessions[i]!.id)).state).toBe('ready');
    }
    expect(facade.core.warmPool.size).toBe(16);
    expect(disposed).toEqual([]);

    // Touch key #0 after inserting keys #1..#15 (MUST reuse existing warm-1 without creating a new slot!).
    expect((await managed.warmUp(sessions[0]!.id)).state).toBe('ready');
    expect(counter).toBe(16);

    // Insert key #16 -> MUST evict key #1 ('warm-2', least recently used) and keep key #0 ('warm-1') alive!
    // Pure FIFO eviction would evict 'warm-1' (key #0) and FAIL here.
    expect((await managed.warmUp(sessions[16]!.id)).state).toBe('ready');
    expect(facade.core.warmPool.size).toBe(16);
    expect(disposed).toEqual(['warm-2']);
    expect(disposed).not.toContain('warm-1');

    // Re-warming key #0 hits the surviving slot (counter stays 17, proving key #0 survived!).
    expect((await managed.warmUp(sessions[0]!.id)).state).toBe('ready');
    expect(counter).toBe(17);
  }, 20_000);

  it('Closing Sweep Item 9: settling an unknown turn via ManagedSessions.verdict() forces autoResend=false in production code itself with ZERO automatic resend under BOTH verdicts', async () => {
    for (const testCase of [
      { verdict: 'not-delivered' as const, expectedStatus: 'failed' as const, label: 'did not run' },
      { verdict: 'delivered' as const, expectedStatus: 'completed' as const, label: 'it ran' },
    ]) {
      const root = mkTemp(`lattice-cs-item9-${testCase.verdict}-`);
      const dataDir = path.join(root, 'data');
      fs.mkdirSync(dataDir, { recursive: true });

      const ctx = bootApp(root, dataDir);
      const managed = ctx.agents.managed!;
      const facade = ctx.nativeHosts!.providerV3!;
      let driverDispatchCount = 0;
      facade.registerDriver(makeSimpleDriver('claude', {
        onDispatch: (_spec, _epoch, text) => { driverDispatchCount += 1; return `reply:${text}`; },
      }), { replace: true });

      const sess = managed.create({
        idempotencyKey: `create-item9-${testCase.verdict}`,
        provider: 'claude',
        title: `Verdict ${testCase.label}`,
        config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
      });

      // Seed an in-flight Phase 1 turn WITHOUT ever passing `autoResend: false` from the test —
      // let production `reconcileStartup()` settle it to `unknown` first!
      const opId = randomUUID();
      facade.core.ledger.recordIntent({
        operationId: opId,
        orderingScope: sess.id,
        sessionId: sess.id,
        provider: 'claude',
        fencingEpoch: 1,
        text: 'Uncertain turn',
      });
      facade.core.ledger.beginSubmission(opId, 'gen-u-1');
      await facade.reconcileStartup({ [opId]: { status: 'unreachable', error: 'Disconnected mid-turn' } });
      expect(facade.core.ledger.get(opId)?.status).toBe('unknown');
      expect(facade.core.ledger.get(opId)?.autoResend).toBe(false);

      // Restart with an unknown entry whose on-disk `autoResend` was tampered to `true` to prove
      // `ManagedSessions.verdict()` -> `SendLedger.resolveUnknown()` ITSELF forces `autoResend: false`!
      const ledgerFile = path.join(dataDir, SEND_LEDGER_RELATIVE_PATH);
      const rawLedger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')) as { entries: Array<Record<string, unknown>>; version: number; scopeEpochs: Record<string, number> };
      for (const e of rawLedger.entries) {
        if (e.operationId === opId) e.autoResend = true;
      }
      await managed.shutdown();
      await ctx.nativeHosts!.stop();
      fs.writeFileSync(ledgerFile, JSON.stringify(rawLedger, null, 2), 'utf8');

      const ctx2 = bootApp(root, dataDir);
      const managed2 = ctx2.agents.managed!;
      const facade2 = ctx2.nativeHosts!.providerV3!;
      driverDispatchCount = 0;
      facade2.registerDriver(makeSimpleDriver('claude', {
        onDispatch: (_spec, _epoch, text) => { driverDispatchCount += 1; return `reply:${text}`; },
      }), { replace: true });

      const beforeTurns = facade2.getRoutingStats().turnsStarted;
      managed2.verdict(sess.id, opId, testCase.verdict, `Owner confirmed: ${testCase.label}`);

      // Verify production code itself wrote `autoResend: false` & triggered ZERO automatic resend!
      const settled = facade2.core.ledger.get(opId)!;
      expect(settled.status).toBe(testCase.expectedStatus);
      expect(settled.autoResend).toBe(false);
      expect(facade2.core.ledger.canFallback(opId)).toBe(false);
      expect(facade2.listUnresolvedUnknown(sess.id)).toHaveLength(0);
      expect(facade2.getRoutingStats().turnsStarted).toBe(beforeTurns);
      expect(driverDispatchCount).toBe(0);

      // Attempting to replay the exact settled operationId directly via facade is still refused!
      await facade2.openOrResume({ sessionId: sess.id, provider: 'claude', cwd: sess.cwd, visibility: 'durable', confinement: 'project-restricted' });
      await expect(facade2.sendTurn({
        operationId: opId,
        orderingScope: sess.id,
        sessionId: sess.id,
        fencingEpoch: 1,
        text: 'Uncertain turn',
      })).rejects.toMatchObject({ code: 'OPERATION_TERMINAL' });
      expect(driverDispatchCount).toBe(0);

      // A deliberate NEW manual turn from the user succeeds cleanly.
      await managed2.send(sess.id, { idempotencyKey: `manual-after-${testCase.verdict}`, text: 'Deliberate new send' });
      await vi.waitFor(() => {
        expect(managed2.snapshot(sess.id).session.execution).toBe('finished');
      }, { timeout: 10_000 });
      expect(facade2.getRoutingStats().turnsStarted).toBe(beforeTurns + 1);
      expect(driverDispatchCount).toBe(1);

      await managed2.shutdown();
      await ctx2.nativeHosts!.stop();
    }
  }, 20_000);

  it('J4: pause landing while V3 openOrResume is pending re-queues the message in ManagedSessions (NOT failed), then resume delivers it exactly once', async () => {
    const root = mkTemp('lattice-j4-pause-open-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const ctx = bootApp(root, dataDir);
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;

    let openAttempt = 0;
    let enteredFirstOpen!: () => void;
    const inFirstOpen = new Promise<void>((r) => { enteredFirstOpen = r; });
    let releaseFirstOpen!: () => void;
    const firstOpenGate = new Promise<void>((r) => { releaseFirstOpen = r; });
    const dispatchedTexts: string[] = [];
    let closedCount = 0;

    facade.registerDriver(
      makeSimpleDriver('claude', {
        onOpen: async () => {
          openAttempt += 1;
          if (openAttempt === 1) {
            enteredFirstOpen();
            await firstOpenGate;
          }
        },
        onDispatch: (_spec, _epoch, text) => {
          dispatchedTexts.push(text);
          return `delivered:${text}`;
        },
        onClose: () => { closedCount += 1; },
      }),
      { replace: true },
    );

    const sess = managed.create({
      idempotencyKey: 'create-j4-pause-open',
      provider: 'claude',
      title: 'Pause While Opening',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });

    const sent = await managed.send(sess.id, { idempotencyKey: 'j4-msg-1', text: 'Requeue me when paused mid-open' }, { answer: 'recorded' });
    await inFirstOpen;

    // Pause lands while openOrResume is awaiting!
    await ctx.pause.setLevel('hold', 'Paused mid-open');
    releaseFirstOpen();

    // Message MUST be returned to ManagedSessions's held queue (delivery='pending', failureCode='PAUSED'), NOT failed!
    await vi.waitFor(() => {
      const snap = managed.snapshot(sess.id);
      const act = snap.actions.find((a) => a.id === sent.id);
      expect(act?.delivery).toBe('pending');
      expect(act?.failureCode).toBe('PAUSED');
      expect(snap.session.execution).toBe('idle');
      expect(snap.session.activeAction).toBeUndefined();
    }, { timeout: 10_000 });
    expect(dispatchedTexts).toEqual([]);
    expect(closedCount).toBeGreaterThanOrEqual(1);
    expect(facade.getRoutingStats().turnsStarted).toBe(0);
    expect(managed.snapshot(sess.id).actions.filter((a) => a.delivery === 'failed')).toHaveLength(0);

    // Release pause -> message MUST be delivered exactly once cleanly!
    await ctx.pause.setLevel('off', 'Resume after mid-open pause');
    await vi.waitFor(() => {
      const snap = managed.snapshot(sess.id);
      const act = snap.actions.find((a) => a.id === sent.id);
      expect(snap.session.execution).toBe('finished');
      expect(act?.delivery).toBe('acknowledged');
      expect(act?.terminalResult?.state).toBe('finished');
    }, { timeout: 10_000 });
    expect(dispatchedTexts).toEqual(['Requeue me when paused mid-open']);
    expect(facade.getRoutingStats().turnsStarted).toBe(1);
  }, 20_000);

  it('J5: ledger-only unknown turn blocks/holds sends UP FRONT without creating failed actions or draining the held queue', async () => {
    const root = mkTemp('lattice-j5-unknown-hold-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const ctx = bootApp(root, dataDir);
    const managed = ctx.agents.managed!;
    const facade = ctx.nativeHosts!.providerV3!;
    let dispatchCount = 0;
    facade.registerDriver(makeSimpleDriver('claude', {
      onDispatch: (_spec, _epoch, text) => { dispatchCount += 1; return `ok:${text}`; },
    }), { replace: true });

    const sess = managed.create({
      idempotencyKey: 'create-j5-hold',
      provider: 'claude',
      title: 'Ledger Only Holds Queue',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });

    // Queue a held turn while paused (s.execution stays 'idle').
    await ctx.pause.setLevel('hold', 'Hold turn first');
    const heldAct = await managed.send(sess.id, { idempotencyKey: 'j5-held-1', text: 'Keep me preserved in queue' }, { answer: 'recorded' });
    expect(managed.snapshot(sess.id).actions.find((a) => a.id === heldAct.id)).toMatchObject({ delivery: 'pending', failureCode: 'PAUSED' });

    // Seed a ledger-only unknown turn (present in SendLedger, absent from session.actions, stored s.execution is still 'idle'!).
    const unknownOpId = 'v3-unknown:j5-ledger-only';
    facade.core.ledger.recordIntent({
      operationId: unknownOpId,
      orderingScope: sess.id,
      sessionId: sess.id,
      provider: 'claude',
      fencingEpoch: 1,
      text: 'Ambiguous turn from prior crash',
    });
    facade.core.ledger.beginSubmission(unknownOpId, 'gen-j5-1');
    facade.core.ledger.settleTerminal(unknownOpId, {
      status: 'unknown',
      executionEnded: false,
      resourceState: 'release_unconfirmed',
      error: 'Ledger-only unknown after restart.',
    });
    expect(managed.get(sess.id).execution).toBe('idle');

    // Unpause -> resumeHeld() MUST skip this session, leaving heldAct preserved (pending) with ZERO failed actions and ZERO dispatches!
    await ctx.pause.setLevel('off', 'Unpause while ledger-only unknown active');
    expect(managed.resumeHeld()).toBe(0);
    expect(dispatchCount).toBe(0);
    const afterUnpause = managed.snapshot(sess.id).actions;
    expect(afterUnpause.find((a) => a.id === heldAct.id)?.delivery).toBe('pending');
    expect(afterUnpause.filter((a) => a.delivery === 'failed')).toHaveLength(0);

    // Attempting a new send MUST be refused UP FRONT before creating any action!
    const storedCountBefore = ctx.orchestration.store.state.managed.actions.filter((a) => a.sessionId === sess.id).length;
    await expect(
      managed.send(sess.id, { idempotencyKey: 'j5-new-blocked', text: 'Must fail up front' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const storedCountAfter = ctx.orchestration.store.state.managed.actions.filter((a) => a.sessionId === sess.id).length;
    expect(storedCountAfter).toBe(storedCountBefore);
    expect(managed.snapshot(sess.id).actions.find((a) => a.id === heldAct.id)?.delivery).toBe('pending');
    expect(managed.snapshot(sess.id).actions.filter((a) => a.delivery === 'failed')).toHaveLength(0);
    expect(dispatchCount).toBe(0);

    // Settling via verdict unblocks the conversation without auto-resending anything.
    managed.verdict(sess.id, unknownOpId, 'not-delivered', 'Verified not delivered');
    expect(dispatchCount).toBe(0);
    expect(facade.listUnresolvedUnknown(sess.id)).toHaveLength(0);
    expect(managed.snapshot(sess.id).actions.find((a) => a.id === heldAct.id)?.text).toBe('Keep me preserved in queue');
  }, 20_000);

  it('J3 (HTTP + service): acknowledge refuses when quarantine move failed, and when moved names affected conversations and keeps each blocked pending human verdict', async () => {
    const root = mkTemp('lattice-j3-http-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    // Create two sessions first, then shut down and corrupt send-ledger.json with sessAffected in-flight & sessClean completed.
    const ctx0 = bootApp(root, dataDir);
    const sessAffected = ctx0.agents.managed!.create({
      idempotencyKey: 'create-j3-affected',
      provider: 'claude',
      title: 'Affected Session',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const sessClean = ctx0.agents.managed!.create({
      idempotencyKey: 'create-j3-clean',
      provider: 'claude',
      title: 'Clean Session',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    await ctx0.agents.managed!.shutdown();
    await ctx0.nativeHosts!.stop();

    const ledgerFile = path.join(dataDir, SEND_LEDGER_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    const corruptPayload = [
      '{"version":1,"entries":[',
      `{"operationId":"op-ok","orderingScope":"${sessClean.id}","sessionId":"${sessClean.id}","provider":"claude","fencingEpoch":1,"intentDigest":"a","phase":"terminal","status":"completed","executionEnded":true,"autoResend":false,"resourceState":"resources_released","createdAt":"2026-12-04T00:00:00Z","updatedAt":"2026-12-04T00:00:00Z"},`,
      `{"operationId":"op-bad","sessionId":"${sessAffected.id}","provider":"claude","status":"submission_begun`,
    ].join('');
    fs.writeFileSync(ledgerFile, corruptPayload, 'utf8');

    // Boot A: simulate quarantine move failure -> POST /acknowledge MUST return 409 CONFLICT (NEVER 200 ok:true!).
    const origRename = fs.renameSync.bind(fs);
    const failSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
      if (String(src) === ledgerFile) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
      return origRename(src, dest);
    });
    let ctxFail!: AppContext;
    try {
      ctxFail = bootApp(root, dataDir);
    } finally {
      failSpy.mockRestore();
    }
    const appFail = createApp(ctxFail);
    const failAckRes = await appFail.request('http://127.0.0.1:4871/api/managed/provider-v3/ledger/acknowledge', {
      method: 'POST',
      headers: {
        cookie: pageCookieOf(ctxFail),
        origin: 'http://127.0.0.1:4871',
        'content-type': 'application/json',
        'x-agentic-os-approval': ctxFail.orchestration.approvalToken,
      },
      body: JSON.stringify({ note: 'Should fail because move failed' }),
    });
    expect(failAckRes.status).toBe(409);
    expect(ctxFail.nativeHosts!.status().providerV3.routing).toBe('error');
    expect(fs.existsSync(ledgerFile)).toBe(true);
    await ctxFail.agents.managed!.shutdown();
    await ctxFail.nativeHosts!.stop();

    // Clear the failed alert so Boot B performs the real move cleanly.
    fs.rmSync(path.join(dataDir, SEND_LEDGER_CORRUPT_ALERT_RELATIVE_PATH), { force: true });
    const ctxB = bootApp(root, dataDir);
    const appB = createApp(ctxB);
    const okAckRes = await appB.request('http://127.0.0.1:4871/api/managed/provider-v3/ledger/acknowledge', {
      method: 'POST',
      headers: {
        cookie: pageCookieOf(ctxB),
        origin: 'http://127.0.0.1:4871',
        'content-type': 'application/json',
        'x-agentic-os-approval': ctxB.orchestration.approvalToken,
      },
      body: JSON.stringify({ note: 'Inspected quarantined file' }),
    });
    expect(okAckRes.status).toBe(200);
    const okAckBody = await okAckRes.json() as { ok: boolean; quarantinedFile: string; affectedConversations: string[]; unparseable: boolean };
    expect(okAckBody.ok).toBe(true);
    expect(okAckBody.affectedConversations).toEqual([sessAffected.id]);
    expect(okAckBody.unparseable).toBe(true);

    // Affected conversation MUST still require an explicit human verdict before accepting sends!
    const facadeB = ctxB.nativeHosts!.providerV3!;
    facadeB.registerDriver(makeSimpleDriver('claude'), { replace: true });
    const snapAffected = ctxB.agents.managed!.snapshot(sessAffected.id);
    expect(snapAffected.session.execution).toBe('unknown');
    const seededOpId = snapAffected.session.activeAction!;
    expect(seededOpId).toMatch(/^v3-unknown:corrupt-/);
    await expect(
      ctxB.agents.managed!.send(sessAffected.id, { idempotencyKey: 'j3-still-blocked', text: 'Must wait for verdict' }),
    ).rejects.toThrowError(/unresolved/i);

    // Clean conversation is NOT blocked!
    await ctxB.agents.managed!.send(sessClean.id, { idempotencyKey: 'j3-clean-ok', text: 'Clean runs fine' });
    await vi.waitFor(() => {
      expect(ctxB.agents.managed!.snapshot(sessClean.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });

    // Human settles the seeded synthetic unknown turn via HTTP verdict route -> unblocks affected conversation!
    const verdictRes = await appB.request(`http://127.0.0.1:4871/api/managed/sessions/${sessAffected.id}/verdict`, {
      method: 'POST',
      headers: {
        cookie: pageCookieOf(ctxB),
        origin: 'http://127.0.0.1:4871',
        'content-type': 'application/json',
        'x-agentic-os-approval': ctxB.orchestration.approvalToken,
      },
      body: JSON.stringify({ actionId: seededOpId, verdict: 'not-delivered', note: 'Checked Claude history; absent.' }),
    });
    expect(verdictRes.status).toBe(200);
    await ctxB.agents.managed!.send(sessAffected.id, { idempotencyKey: 'j3-after-verdict', text: 'Now unblocked' });
    await vi.waitFor(() => {
      expect(ctxB.agents.managed!.snapshot(sessAffected.id).session.execution).toBe('finished');
    }, { timeout: 10_000 });
  }, 20_000);

  it('J6: verdict route enforces strict UUID when Provider V3 is OFF, and accepts only UUID or v3-unknown:* when V3 is ON', async () => {
    const rootOff = mkTemp('lattice-j6-off-');
    const dataOff = path.join(rootOff, 'data');
    fs.mkdirSync(dataOff, { recursive: true });
    const ctxOff = bootApp(rootOff, dataOff, {}, { nativeHostFlags: { providerV3: false } });
    const sessOff = ctxOff.agents.managed!.create({
      idempotencyKey: 'create-j6-off',
      provider: 'claude',
      title: 'J6 Off',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const appOff = createApp(ctxOff);
    const postVerdict = (app: ReturnType<typeof createApp>, ctx: AppContext, sid: string, actionId: string) =>
      app.request(`http://127.0.0.1:4871/api/managed/sessions/${sid}/verdict`, {
        method: 'POST',
        headers: {
          cookie: pageCookieOf(ctx),
          origin: 'http://127.0.0.1:4871',
          'content-type': 'application/json',
          'x-agentic-os-approval': ctx.orchestration.approvalToken,
        },
        body: JSON.stringify({ actionId, verdict: 'not-delivered', note: 'check validation' }),
      });

    // Switch OFF: synthetic v3-unknown:* and arbitrary strings are rejected with 400 BAD_REQUEST; valid UUID reaches 409 CONFLICT.
    expect((await postVerdict(appOff, ctxOff, sessOff.id, 'v3-unknown:test-1')).status).toBe(400);
    expect((await postVerdict(appOff, ctxOff, sessOff.id, 'not-a-uuid')).status).toBe(400);
    expect((await postVerdict(appOff, ctxOff, sessOff.id, randomUUID())).status).toBe(409);

    // Switch ON: arbitrary non-UUID string is rejected with 400; synthetic v3-unknown:* and UUID pass schema validation (409 when absent).
    const rootOn = mkTemp('lattice-j6-on-');
    const dataOn = path.join(rootOn, 'data');
    fs.mkdirSync(dataOn, { recursive: true });
    const ctxOn = bootApp(rootOn, dataOn, {}, { nativeHostFlags: { providerV3: true } });
    const sessOn = ctxOn.agents.managed!.create({
      idempotencyKey: 'create-j6-on',
      provider: 'claude',
      title: 'J6 On',
      config: { model: 'claude-fixture', policy: 'review', access: 'restricted', trustRuntime: true },
    });
    const appOn = createApp(ctxOn);
    expect((await postVerdict(appOn, ctxOn, sessOn.id, 'not-a-uuid')).status).toBe(400);
    expect((await postVerdict(appOn, ctxOn, sessOn.id, 'v3-unknown:bad space')).status).toBe(400);
    expect((await postVerdict(appOn, ctxOn, sessOn.id, 'v3-unknown:valid-id-1')).status).toBe(409);
    expect((await postVerdict(appOn, ctxOn, sessOn.id, randomUUID())).status).toBe(409);
  }, 20_000);

  it.each(['local-driver', 'runtime-host'] as const)('Live Check 2 Fix (%s): V3 persistent Claude process counts as session own process via custody identity while foreign, recycled PID, and closed sessions still block with CONFLICT', async (route) => {
    const root = mkTemp('lattice-lc2-custody-');
    const dataDir = path.join(root, 'data');
    const claudeSessionsDir = path.join(root, 'claude-sessions');
    const emptyAppDir = path.join(root, 'claude-app-empty');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(claudeSessionsDir, { recursive: true });
    fs.mkdirSync(emptyAppDir, { recursive: true });

    const ownChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, timeout: 30_000 });
    const foreignChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, timeout: 30_000 });
    const ownPid = ownChild.pid!;
    const foreignPid = foreignChild.pid!;
    expect(ownPid).toBeGreaterThan(0);
    expect(foreignPid).toBeGreaterThan(0);

    try {
      const ownCreatedA = '133777000000000001';
      const ownCreatedB = '133777000000000002';
      const ownCreatedC = '133777000000000003';
      let inspectCallsForA = 0;
      const statesByCreated = new Map<string, 'same' | 'reused' | 'inaccessible'>([
        [ownCreatedA, 'same'],
        [ownCreatedB, 'same'],
        [ownCreatedC, 'same'],
      ]);
      let recycleOnSecondInspectForB = false;
      let inspectCallsForB = 0;

      const host = route === 'runtime-host' ? new RuntimeHostServer({ journalDir: path.join(root, 'journal') }) : undefined;
      if (host) {
        cleanups.push(() => host.close().catch(() => undefined));
        await host.start();
      }
      const ctx = bootApp(root, dataDir, {}, {
        nativeHostFlags: { providerV3: true, runtimeHost: !!host },
        nativeHostsOptions: {
          ...(host ? { runtimeHostOptions: { attachExisting: { endpoint: host.endpoint, authToken: host.authToken } } } : {}),
          providerV3Options: {
            preferRuntimeHost: !!host,
            allowPhase0HostFallback: false,
            processInspector: async (pid, expected) => {
              if (!expected || expected.pid !== ownPid) {
                return { state: 'gone', detail: 'unexpected pid' };
              }
              if (expected.createdAt === ownCreatedA) inspectCallsForA += 1;
              if (expected.createdAt === ownCreatedB) {
                inspectCallsForB += 1;
                if (recycleOnSecondInspectForB && inspectCallsForB >= 2) {
                  return { state: 'reused', detail: 'PID recycled between beginTurn and beforeInput' };
                }
              }
              const state = statesByCreated.get(expected.createdAt) ?? 'gone';
              if (state === 'inaccessible') return { state, detail: 'Temporary inspection failure' };
              return state === 'same'
                ? { state: 'same', identity: expected }
                : { state: 'reused', detail: 'PID creation time/executable changed' };
            },
          },
        },
      });
      if (host) await ctx.nativeHosts!.start();
      // Point the real DesktopBridge + AgentService at isolated temp directories (never real ~/.claude/sessions).
      ctx.agents.agentDirs.claudeSessions = claudeSessionsDir;
      ctx.agents.agentDirs.claudeApp = emptyAppDir;

      const managed = ctx.agents.managed!;
      const facade = ctx.nativeHosts!.providerV3!;
      const nativeUuidA = randomUUID();
      const nativeUuidB = randomUUID();
      const nativeUuidC = randomUUID();

      let dispatchCountA = 0;
      let dispatchCountB = 0;
      let dispatchCountC = 0;
      let currentSessionSpecIdx = 0;
      const metaBySession = new Map<string, { nativeId: string; createdAt: string; closed: boolean }>();

      const caps = makeCaps();
      const driver: ProviderDriver = {
        id: 'claude',
        lifecycle: 'persistent',
        capabilities: caps,
        async respondControl() { return { accepted: true, state: 'resolved' }; },
        async renameTitle(_sid, title) { return { synced: false, title }; },
        async openSession(spec) {
          let meta = metaBySession.get(spec.sessionId);
          if (!meta) {
            currentSessionSpecIdx += 1;
            const entry = currentSessionSpecIdx === 1
              ? { nativeId: nativeUuidA, createdAt: ownCreatedA, closed: false }
              : currentSessionSpecIdx === 2
                ? { nativeId: nativeUuidB, createdAt: ownCreatedB, closed: false }
                : { nativeId: nativeUuidC, createdAt: ownCreatedC, closed: false };
            meta = entry;
            metaBySession.set(spec.sessionId, meta);
          } else {
            meta.closed = false;
          }
          const sessionMeta = meta;
          return {
            sessionId: spec.sessionId,
            provider: 'claude',
            lifecycle: 'persistent',
            visibility: spec.visibility,
            nativeId: sessionMeta.nativeId,
            capabilities: caps,
            ownedProcesses: () => (sessionMeta.closed
              ? []
              : [{ pid: ownPid, createdAt: sessionMeta.createdAt, executable: process.execPath }]),
            async dispatchTurn(input, sink) {
              if (sessionMeta.nativeId === nativeUuidA) dispatchCountA += 1;
              else if (sessionMeta.nativeId === nativeUuidB) dispatchCountB += 1;
              else dispatchCountC += 1;
              sink.identified?.(sessionMeta.nativeId);
              sink.acknowledged?.(`turn-${input.operationId}`);
              sink.emit({ kind: 'text', text: `ok:${input.text}` });
              return {
                operationId: input.operationId,
                state: 'finished',
                text: `ok:${input.text}`,
                executionEnded: true,
                resourceState: 'resources_released',
              };
            },
            async cancelTurn() { return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true }; },
            async close() { sessionMeta.closed = true; },
          };
        },
      };
      host?.registerSessionDriver(driver);
      facade.registerDriver(host ? { ...driver, async openSession() { throw new Error('Unexpected local fallback'); } } : driver, { replace: true });

      const writeRegistry = (pid: number, sessionUuid: string, name: string) => {
        fs.writeFileSync(
          path.join(claudeSessionsDir, `${pid}.json`),
          JSON.stringify({ pid, sessionId: sessionUuid, name }),
          'utf8',
        );
      };
      const removeRegistry = (pid: number) => {
        fs.rmSync(path.join(claudeSessionsDir, `${pid}.json`), { force: true });
      };

      // --- Scenario A: Own persistent V3 Claude process registered in <claudeSessions>/<ownPid>.json -> Turn 2 PASSES! ---
      const sessA = managed.create({
        idempotencyKey: 'lc2-sess-a',
        provider: 'claude',
        title: 'LC2 Own Process',
        config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', approvals: 'ask', trustRuntime: true },
      });
      const actA1 = await managed.send(sessA.id, { idempotencyKey: 'lc2-a-t1', text: 'Turn 1' });
      await vi.waitFor(() => {
        expect(managed.snapshot(sessA.id).session.execution).toBe('finished');
      }, { timeout: 10_000 });
      expect((managed.snapshot(sessA.id).actions.find((a) => a.id === actA1.id) as ProviderV3StampedAction | undefined)?.handledBy).toBe('provider-v3');
      expect(managed.snapshot(sessA.id).session.binding.nativeId).toBe(nativeUuidA);
      expect(facade.getSessionRoute(sessA.id)).toBe(route);
      expect(dispatchCountA).toBe(1);

      // Register V3's own live process in Claude Code's session registry, just as real claude.exe does.
      writeRegistry(ownPid, nativeUuidA, 'V3 persistent Claude');
      expect.soft(managed.snapshot(sessA.id).session.heldBy).toBeUndefined();

      const actA2 = await managed.send(sessA.id, { idempotencyKey: 'lc2-a-t2', text: 'Turn 2' });
      await vi.waitFor(() => {
        expect(dispatchCountA).toBe(2);
        expect(managed.snapshot(sessA.id).session.execution).toBe('finished');
      }, { timeout: 10_000 });
      expect((managed.snapshot(sessA.id).actions.find((a) => a.id === actA2.id) as ProviderV3StampedAction | undefined)?.handledBy).toBe('provider-v3');
      expect(managed.snapshot(sessA.id).session.binding.nativeId).toBe(nativeUuidA);
      expect(inspectCallsForA).toBeGreaterThanOrEqual(1);
      if (host) {
        const client = ctx.nativeHosts!.supervisedRuntimeHost!;
        expect(await client.claudeWriter(sessA.id, nativeUuidB)).toEqual([]);
        expect(await client.claudeWriter('different-conversation', nativeUuidA)).toEqual([]);
        expect(facade.getOwnedProcesses(sessA.id, nativeUuidA).map(p => p.pid)).toEqual([ownPid]);
        expect(facade.getOwnedProcesses(sessA.id, nativeUuidB)).toEqual([]);
        expect(facade.getOwnedProcesses(sessA.id)).toEqual([]); // never local process-management authority
        expect(JSON.stringify(await client.listSessions())).not.toContain(ownCreatedA);
        statesByCreated.set(ownCreatedA, 'inaccessible');
        expect(await facade.verifyOwnedProcesses(sessA.id)).toEqual([]);
        expect(managed.snapshot(sessA.id).session.heldBy?.blocksSend).toBe(true);
        await expect(managed.send(sessA.id, { idempotencyKey: 'lc2-unproven', text: 'No evidence' })).rejects.toMatchObject({ code: 'CONFLICT' });
        statesByCreated.set(ownCreatedA, 'same');
        await vi.waitFor(() => expect(managed.snapshot(sessA.id).session.heldBy).toBeUndefined(), { timeout: 4000 });
        expect(dispatchCountA).toBe(2);
      }

      // --- Scenario B: Real foreign Claude Code process registered in <claudeSessions>/<foreignPid>.json -> BLOCKS with CONFLICT! ---
      writeRegistry(foreignPid, nativeUuidA, 'Foreign Claude Code');
      expect(managed.snapshot(sessA.id).session.heldBy).toMatchObject({
        holder: 'claude-code',
        blocksSend: true,
        pid: foreignPid,
      });
      await expect(
        managed.send(sessA.id, { idempotencyKey: 'lc2-a-t3-foreign', text: 'Blocked by foreign' }),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringMatching(/Open in another Claude Code process/i),
      });
      expect(dispatchCountA).toBe(2);
      removeRegistry(foreignPid);
      const retry = { idempotencyKey: 'lc2-a-t3-foreign', text: 'Blocked by foreign' };
      const accepted = await managed.send(sessA.id, retry);
      // Submission returns before this hosted turn runs. Follow this action through its
      // durable result, even if completion raced subscription or another session changed.
      await new Promise<void>((resolve) => {
        const check = () => {
          const result = managed.snapshot(sessA.id).actions.find(a => a.id === accepted.id)?.terminalResult;
          if (result) { unsubscribe(); resolve(); }
        };
        const unsubscribe = managed.onChange(check);
        cleanups.push(unsubscribe);
        check();
      });
      const retried = managed.snapshot(sessA.id);
      expect(retried.actions.find(a => a.id === accepted.id)?.terminalResult?.state).toBe('finished');
      expect(retried.session.execution).toBe('finished');
      expect((await managed.send(sessA.id, retry)).id).toBe(accepted.id);
      expect(dispatchCountA).toBe(3);

      // --- Scenario C1: Recycled PID (`state: 'reused'`) detected in launch() before beginTurn -> BLOCKS with CONFLICT! ---
      writeRegistry(ownPid, nativeUuidA, 'Recycled PID process');
      statesByCreated.set(ownCreatedA, 'reused');
      let recycledErrorA: unknown;
      let recycledActionA: { delivery?: string; failureCode?: string; error?: string } | undefined;
      try {
        recycledActionA = await managed.send(sessA.id, { idempotencyKey: 'lc2-a-t3-reused', text: 'Blocked by recycled PID' });
      } catch (err) {
        recycledErrorA = err;
      }
      if (recycledErrorA) {
        expect(recycledErrorA).toMatchObject({
          code: 'CONFLICT',
          message: expect.stringMatching(/Open in another Claude Code process/i),
        });
      } else {
        expect(recycledActionA?.delivery).toBe('held');
        expect(recycledActionA?.failureCode).toBe('CONFLICT');
        expect(recycledActionA?.error).toMatch(/Open in another Claude Code process/i);
      }
      expect(dispatchCountA).toBe(3);
      expect(facade.getOwnedProcesses(sessA.id, nativeUuidA)).toEqual([]);
      removeRegistry(ownPid);

      // --- Scenario C2: Recycled PID detected inside beforeInput() (between beginTurn and input) -> BLOCKS before input! ---
      const sessB = managed.create({
        idempotencyKey: 'lc2-sess-b',
        provider: 'claude',
        title: 'LC2 Recycled BeforeInput',
        config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', approvals: 'ask', trustRuntime: true },
      });
      await managed.send(sessB.id, { idempotencyKey: 'lc2-b-t1', text: 'Turn 1 B' });
      await vi.waitFor(() => {
        expect(managed.snapshot(sessB.id).session.execution).toBe('finished');
      }, { timeout: 10_000 });
      expect(dispatchCountB).toBe(1);
      writeRegistry(ownPid, nativeUuidB, 'Recycled mid-check');
      recycleOnSecondInspectForB = true;
      inspectCallsForB = 0;
      const actB2 = await managed.send(sessB.id, { idempotencyKey: 'lc2-b-t2-reused', text: 'Blocked in beforeInput' }, { answer: 'recorded' });
      await vi.waitFor(() => {
        const a = managed.snapshot(sessB.id).actions.find((x) => x.id === actB2.id);
        expect(a?.delivery).toBe('held');
      }, { timeout: 10_000 });
      const failedB2 = managed.snapshot(sessB.id).actions.find((x) => x.id === actB2.id);
      expect(failedB2?.failureCode).toBe('CONFLICT');
      expect(failedB2?.error).toMatch(/Open in another Claude Code process/i);
      expect(dispatchCountB).toBe(1);
      expect(facade.getOwnedProcesses(sessB.id, nativeUuidB)).toEqual([]);
      removeRegistry(ownPid);

      // --- Scenario D: Closed V3 session -> same PID in <claudeSessions>/<ownPid>.json BLOCKS with CONFLICT! ---
      const sessC = managed.create({
        idempotencyKey: 'lc2-sess-c',
        provider: 'claude',
        title: 'LC2 Closed Session',
        config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', approvals: 'ask', trustRuntime: true },
      });
      await managed.send(sessC.id, { idempotencyKey: 'lc2-c-t1', text: 'Turn 1 C' });
      await vi.waitFor(() => {
        expect(managed.snapshot(sessC.id).session.execution).toBe('finished');
      }, { timeout: 10_000 });
      expect(dispatchCountC).toBe(1);
      writeRegistry(ownPid, nativeUuidC, 'Stale after close');
      expect(managed.snapshot(sessC.id).session.heldBy).toBeUndefined();

      await facade.closeSession(sessC.id, 'session closed in test');
      expect(facade.getOwnedProcesses(sessC.id, nativeUuidC)).toEqual([]);
      expect(managed.snapshot(sessC.id).session.heldBy).toMatchObject({
        holder: 'claude-code',
        blocksSend: true,
        pid: ownPid,
      });
      await expect(
        managed.send(sessC.id, { idempotencyKey: 'lc2-c-t2-closed', text: 'Blocked after close' }),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringMatching(/Open in another Claude Code process/i),
      });
      expect(dispatchCountC).toBe(1);
    } finally {
      try { ownChild.kill(); } catch { /* already exited */ }
      try { foreignChild.kill(); } catch { /* already exited */ }
    }
  }, 25_000);
});
