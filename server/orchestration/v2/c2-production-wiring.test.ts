import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../../agents/managed/contract.js';
import { createContext, type AppContext } from '../../app.js';
import { gitExecutable } from '../../lib/git-safety.js';
import { NativeHostsManager } from '../../native-hosts/manager.js';
import { TeamEngineExclusionGuard } from '../engine-guard.js';
import { SWARM_LEAD_TOOL_NAMES } from './lead-tools.js';
import {
  call,
  createApp,
  ownerAct,
  standInAgentPlaces,
  submitLikeARuntime,
  testConfig,
  waitFor,
} from '../../__tests__/helpers.js';
import {
  createManagedWakeDispatchAdapter,
  createProductionScopedWorkerProvisioner,
  ensureExternalMcpPrincipalAgent,
  syncManagedAgentsToRegistry,
  toPersistentAgentId,
  type ExternalWakeNotification,
  type ManagedSessionLike,
  type ManagedWakeTarget,
} from './live-bridges.js';

/**
 * BB-1 Production Wiring Acceptance Proof:
 * Boots the real server app (`createContext` + `createApp` + `NativeHostsManager` + real `ManagedSessions`
 * + real `WorktreeService`) with a stand-in `RuntimeAdapter` on a disposable git project — ZERO fixture
 * `provisionScopedWorker` stubs — and exercises real owner-control HTTP routes, failure rollback/idempotence,
 * production startup dispatch reconciliation, grant-hardened queued wakes, and notification-only wake delivery.
 */

class StandInRuntimeAdapter implements RuntimeAdapter {
  readonly id = 'bb1-stand-in-runtime';
  readonly calls: Array<{
    readonly spec: RuntimeSpec;
    readonly sink: RuntimeSink;
    readonly finish: (result: Awaited<RuntimeHandle['done']>) => void;
    reply: (text: string) => void;
  }> = [];

  models = async () => [{ id: 'standin-model-1', label: 'Stand-in Model', efforts: ['high'], images: false }];

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((resolve) => {
      finish = resolve;
    });
    let ackResolve!: () => void;
    const acknowledged = new Promise<void>((resolve) => {
      ackResolve = resolve;
    });
    const entry = {
      spec,
      sink,
      finish,
      reply: (text: string) => {
        void acknowledged.then(() => {
          sink.event({ kind: 'text', text });
          finish({ state: 'finished' });
        });
      },
    };
    this.calls.push(entry);
    queueMicrotask(() => {
      sink.binding(spec.nativeId ?? `native-${spec.osId}`, {
        requested: spec.config.policy,
        version: 'bb1-stand-in/1',
        runtime: {},
        enforcement: ['stand-in fixture only'],
        limitations: ['not a real provider'],
        observedAt: new Date().toISOString(),
        verified: 'fixture-tested',
      });
      void submitLikeARuntime(
        sink,
        (error) => finish({ state: 'failed', error }),
        () => {
          sink.acknowledged(`turn-${spec.actionId}`);
          ackResolve();
        },
      );
    });
    return {
      generation: spec.generation ?? randomUUID(),
      done,
      cleanupCause: () => 'cooperative' as const,
      interrupt: async () => {
        finish({ state: 'interrupted' });
        return 'stand-in interrupt receipt';
      },
      close: async () => {
        finish({ state: 'unknown' });
      },
    };
  }
}

const cleanups: Array<() => Promise<unknown>> = [];
const tempDirs: string[] = [];

function futureGrantExpiry(minutes = 45): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      // Best-effort teardown of app contexts and native hosts.
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  vi.restoreAllMocks();
});

function initDisposableGitRepo(repoDir: string): void {
  const git = gitExecutable();
  if (!git) {
    throw new Error('git executable not found on PATH for disposable test repository.');
  }
  fs.mkdirSync(repoDir, { recursive: true });
  const runGit = (args: string[]) =>
    execFileSync(git, ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], {
      cwd: repoDir,
      stdio: 'pipe',
      windowsHide: true,
    });
  runGit(['init']);
  runGit(['config', 'user.name', 'Lattice Test']);
  runGit(['config', 'user.email', 'test@localhost']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Disposable Project\n', 'utf8');
  runGit(['add', '.']);
  runGit(['commit', '-m', 'initial commit']);
}

async function bootRealProductionApp(options: { readonly now?: () => Date } = {}) {
  const { config, root } = testConfig();
  tempDirs.push(root);
  const repoDir = path.join(root, 'repo-alpha');
  initDisposableGitRepo(repoDir);
  config.roots = Array.from(new Set([...config.roots, repoDir]));

  const ctx = createContext(config, {
    seedReal: false,
    nativeHostFlags: {
      orchestrationV2: true,
      shadowDb: true,
    },
    ...(options.now ? { nativeHostsOptions: { now: options.now } } : {}),
  });
  standInAgentPlaces(ctx);

  const standIn = new StandInRuntimeAdapter();
  const managedInternal = ctx.agents.managed as unknown as {
    deps: { adapters?: Record<string, RuntimeAdapter>; checkWriter?: () => Promise<undefined> };
  };
  managedInternal.deps.adapters = {
    ...(managedInternal.deps.adapters ?? {}),
    codex: standIn,
    claude: standIn,
  };
  managedInternal.deps.checkWriter = async () => undefined;

  ctx.store.state.projects.push({
    id: 'alpha',
    name: 'Alpha Repo',
    rootPath: repoDir,
    archived: false,
  } as never);

  await ctx.nativeHosts!.start();

  cleanups.push(async () => {
    await ctx.rooms?.stop();
    await ctx.orchestration.stop();
    await ctx.agents.managed?.shutdown();
    await ctx.nativeHosts?.stop();
    await ctx.providers.runner.shutdown();
  });

  const app = createApp(ctx);
  const actHeaders = ownerAct(ctx);

  return { ctx, app, root, repoDir, standIn, actHeaders };
}

describe('BB-1 — Production Scoped Worker/Lead Provisioner & Startup Reconciliation', () => {
  it('exercises real owner-control HTTP routes: Draft zero auto-turn, fresh scoped Lead & default scoped worker with isolated worktrees, explicit opt-in existing agent preserving identity, and real Start + dispatch through stand-in provider', async () => {
    const { ctx, app, repoDir, standIn, actHeaders } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;
    expect(orch).toBeDefined();

    // Seed a pre-existing managed agent with its own identity so we can prove explicit opt-in attachment preserves it.
    const existingSession = ctx.agents.managed!.create({
      idempotencyKey: 'bb1-preexisting-agent-1',
      provider: 'codex',
      title: 'Pre-Existing Specialist',
      projectId: 'alpha',
      config: {
        model: 'standin-model-1',
        role: 'edit',
        policy: 'workspace',
        access: 'restricted',
        network: 'off',
        trustRuntime: true,
      },
    });
    const existingAgentId = toPersistentAgentId(existingSession.id);
    const beforeSnapshot = {
      title: existingSession.title,
      provider: existingSession.provider,
      cwd: existingSession.cwd,
      configVersion: existingSession.configVersion,
    };

    // 1. Manual Draft creation with fresh scoped Lead -> ZERO auto-turn!
    const created = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'BB-1 Production Wiring Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'lead-alpha', provider: 'codex' },
      },
      actHeaders,
    );
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    expect(created.json.run.status).toBe('pending');
    const runId = created.json.run.id as string;
    const leadAgentId = created.json.leadAgentId as string;
    expect(leadAgentId).toMatch(/^agent_[a-f0-9]{16}$/);
    expect(standIn.calls).toHaveLength(0);

    const leadBinding = orch.getRunAgentBinding(runId, leadAgentId)!;
    expect(leadBinding).toBeDefined();
    expect(leadBinding.kind).toBe('scoped_worker');
    expect(leadBinding.worktreePath).not.toBe(repoDir);
    expect(fs.existsSync(path.join(leadBinding.worktreePath, '.git'))).toBe(true);
    const leadSession = ctx.agents.managed!.get(leadBinding.managedSessionId);
    // The Swarm redesign (2026-12-09) lifted the forced Project Restricted: a new swarm agent takes the access the app gives
    // a new managed agent (here no starting point is set, so Codex starts in Standard Local with the internet on).
    expect(leadSession.config).toMatchObject({
      access: 'standard',
      network: 'on',
      role: 'coordinate',
      policy: 'review',
    });
    expect(leadSession.execution).toBe('idle');

    // 2. Owner authorizes explicit bounded RunGrant via real HTTP route.
    const granted = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/grant`,
      {
        allowedTools: ['dispatch_task', 'provision_worker', 'check_updates', 'ack_updates'],
        maxAgents: 5,
        maxDispatches: 5,
        maxWakes: 5,
        expiresAt: futureGrantExpiry(),
        allowScopedWorkers: true,
        autoWakeCoordinator: true,
      },
      actHeaders,
    );
    expect(granted.status, JSON.stringify(granted.json)).toBe(200);
    expect(granted.json.grant.state).toBe('active');

    // 3. Provision a fresh scoped worker explicitly via real `/workers` route -> independent isolated worktree!
    const addedWorker = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/workers`,
      { label: 'worker-explicit', provider: 'codex', role: 'edit' },
      actHeaders,
    );
    expect(addedWorker.status, JSON.stringify(addedWorker.json)).toBe(200);
    expect(addedWorker.json.lifecycleKind).toBe('scoped_worker');
    const explicitWorkerBinding = addedWorker.json.binding;
    expect(explicitWorkerBinding.worktreePath).not.toBe(repoDir);
    expect(explicitWorkerBinding.worktreePath).not.toBe(leadBinding.worktreePath);
    expect(fs.existsSync(path.join(explicitWorkerBinding.worktreePath, '.git'))).toBe(true);
    expect(ctx.agents.managed!.get(explicitWorkerBinding.managedSessionId).config).toMatchObject({
      access: 'standard',
      network: 'on',
      role: 'edit',
      policy: 'workspace',
    });
    expect(standIn.calls).toHaveLength(0);

    // 4. Explicitly opt-in attach the pre-existing managed agent -> preserves prior identity & history!
    const attached = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/workers`,
      { attachAgentId: existingAgentId },
      actHeaders,
    );
    expect(attached.status, JSON.stringify(attached.json)).toBe(200);
    expect(attached.json.lifecycleKind).toBe('attached_existing');
    expect(attached.json.binding.preservedIdentity).toMatchObject(beforeSnapshot);
    const existingAfterAttach = ctx.agents.managed!.get(existingSession.id);
    expect(existingAfterAttach.title).toBe(beforeSnapshot.title);
    expect(existingAfterAttach.provider).toBe(beforeSnapshot.provider);
    expect(existingAfterAttach.cwd).toBe(beforeSnapshot.cwd);
    expect(existingAfterAttach.configVersion).toBe(beforeSnapshot.configVersion);
    expect(standIn.calls).toHaveLength(0);

    // 5. Start the run (which automatically triggers durable Lead kickoff) + create two tasks.
    const started = await call(app, 'PATCH', `/api/native-hosts/swarm/runs/${runId}`, { status: 'running' }, actHeaders);
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    expect(started.json.run.status).toBe('running');
    expect(started.json.kickoff).toMatchObject({ ok: true, state: 'committed', turnExecutionClaimed: true });

    const leadKickoffTurn = await waitFor(() => standIn.calls.find(
      (c) => c.spec.osId === leadBinding.managedSessionId && !c.spec.text.includes('worker_done'),
    ));
    leadKickoffTurn.reply('Lead acknowledged initial kickoff.');

    const t1Res = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/tasks',
      {
        runId,
        projectId: 'alpha',
        title: 'Default Scoped Worker Task',
        description: 'Run via production provisioner on a fresh isolated worktree.',
      },
      actHeaders,
    );
    expect(t1Res.status).toBe(200);
    const task1Id = t1Res.json.task.id as string;

    const t2Res = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/tasks',
      {
        runId,
        projectId: 'alpha',
        title: 'Attached Existing Agent Task',
        description: 'Run on the explicitly attached pre-existing agent.',
      },
      actHeaders,
    );
    expect(t2Res.status).toBe(200);
    const task2Id = t2Res.json.task.id as string;

    // 6. Dispatch task 1 with NO agentId -> default fresh scoped worker provisioned & dispatched through stand-in provider!
    const d1 = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/dispatch`,
      { taskId: task1Id },
      actHeaders,
    );
    expect(d1.status, JSON.stringify(d1.json)).toBe(200);
    expect(d1.json.managedSessionId).not.toBe(existingSession.id);
    expect(d1.json.managedSessionId).not.toBe(leadBinding.managedSessionId);
    const defaultWorkerBinding = orch.getRunAgentBinding(runId, d1.json.agentId as string)!;
    expect(defaultWorkerBinding.kind).toBe('scoped_worker');
    expect(defaultWorkerBinding.worktreePath).not.toBe(repoDir);
    expect(defaultWorkerBinding.worktreePath).not.toBe(leadBinding.worktreePath);
    expect(defaultWorkerBinding.worktreePath).not.toBe(explicitWorkerBinding.worktreePath);
    expect(fs.existsSync(path.join(defaultWorkerBinding.worktreePath, '.git'))).toBe(true);

    const turn1 = await waitFor(() => standIn.calls.find((c) => c.spec.osId === d1.json.managedSessionId));
    expect(path.resolve(turn1.spec.cwd).toLowerCase()).toBe(path.resolve(defaultWorkerBinding.worktreePath).toLowerCase());
    turn1.reply('Scoped worker completed task 1 cleanly.');

    // Reactive settlement completes task 1 and wakes the scoped Lead!
    const leadWakeTurn = await waitFor(() => standIn.calls.find(
      (c) => c.spec.osId === leadBinding.managedSessionId && c.spec.text.includes('worker_done'),
    ));
    expect(leadWakeTurn.spec.text).toContain('worker_done');
    expect(leadWakeTurn.spec.text).toContain('Scoped worker completed task 1 cleanly.');
    leadWakeTurn.reply('Lead acknowledged completion of task 1.');
    await waitFor(() => (orch.runs.getTask(task1Id)?.status === 'completed' ? true : undefined));

    // 7. Dispatch task 2 to the explicitly attached existing agent -> runs on existing session!
    const d2 = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/dispatch`,
      { taskId: task2Id, agentId: existingAgentId },
      actHeaders,
    );
    expect(d2.status, JSON.stringify(d2.json)).toBe(200);
    expect(d2.json.managedSessionId).toBe(existingSession.id);

    const turn2 = await waitFor(() => standIn.calls.find((c) => c.spec.osId === existingSession.id));
    turn2.reply('Attached existing agent completed task 2.');
    await waitFor(() => (orch.runs.getTask(task2Id)?.status === 'completed' ? true : undefined));
    expect(ctx.agents.managed!.get(existingSession.id).title).toBe(beforeSnapshot.title);
  }, 60_000);

  it('safely rolls back newly created worktrees and sessions on mid-step provisioning failure and stays idempotent on retries', async () => {
    const { ctx, repoDir, root } = await bootRealProductionApp();
    const managed = ctx.agents.managed!;
    const worktrees = ctx.worktrees!;
    const orch = ctx.nativeHosts!.orchestrationV2!;
    // agent worktrees live in this test's own folder, never the user's %LOCALAPPDATA% (2026-12-10)
    expect(path.resolve(worktrees.root).toLowerCase()).toBe(path.resolve(root, 'worktrees').toLowerCase());

    const sessionsBefore = managed.list().length;
    const ensureSpy = vi.spyOn(worktrees, 'ensure');

    // Case A: managed.create throws AFTER worktrees.ensure succeeded -> worktree MUST be discarded!
    const createSpy = vi.spyOn(managed, 'create').mockImplementationOnce(() => {
      throw new Error('Simulated managed.create failure after worktree creation');
    });

    const provisioner = createProductionScopedWorkerProvisioner({
      getManaged: () => managed,
      getWorktrees: () => worktrees,
      getProjects: () => ctx.store.state.projects,
      resolveRepositoryRoot: (id) => ctx.store.state.projects.find((p) => p.id === id)?.rootPath,
      getDb: () => orch.db,
      getWakeNegotiator: () => orch.wakeNegotiator,
    });

    await expect(
      provisioner({
        runId: 'run_fail_create_1',
        label: 'fail-create',
        projectId: 'proj_alpha',
        provider: 'codex',
        role: 'edit',
        policy: 'workspace',
        network: 'off',
        idempotencyKey: 'bb1-fail-create-key-1',
      }),
    ).rejects.toThrow('Simulated managed.create failure');

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    const createdWtA = await ensureSpy.mock.results[0]!.value;
    expect(fs.existsSync(createdWtA.path)).toBe(false);
    expect(managed.list()).toHaveLength(sessionsBefore);
    createSpy.mockRestore();

    // Case B: SQLite sync throws AFTER both worktrees.ensure and managed.create succeeded -> BOTH withdrawn/discarded!
    ensureSpy.mockClear();
    const failingDb = {
      transaction: () => {
        throw new Error('Simulated SQLite sync failure mid-provision');
      },
    } as unknown as AppContext['nativeHosts'] extends { orchestrationV2?: { db: infer D } } ? D : never;

    const provisionerFailingSync = createProductionScopedWorkerProvisioner({
      getManaged: () => managed,
      getWorktrees: () => worktrees,
      getProjects: () => ctx.store.state.projects,
      resolveRepositoryRoot: (id) => ctx.store.state.projects.find((p) => p.id === id)?.rootPath,
      getDb: () => failingDb,
      getWakeNegotiator: () => orch.wakeNegotiator,
    });

    await expect(
      provisionerFailingSync({
        runId: 'run_fail_sync_1',
        label: 'fail-sync',
        projectId: 'proj_alpha',
        provider: 'codex',
        role: 'edit',
        policy: 'workspace',
        network: 'off',
        idempotencyKey: 'bb1-fail-sync-key-1',
      }),
    ).rejects.toThrow('Simulated SQLite sync failure');

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    const createdWtB = await ensureSpy.mock.results[0]!.value;
    expect(fs.existsSync(createdWtB.path)).toBe(false);
    expect(managed.list()).toHaveLength(sessionsBefore);

    // Case C: Exact idempotencyKey retry returns the exact same session & worktree without duplicating either!
    ensureSpy.mockClear();
    const first = await provisioner({
      runId: 'run_idem_1',
      label: 'idem-worker',
      projectId: 'proj_alpha',
      provider: 'codex',
      role: 'edit',
      policy: 'workspace',
      network: 'off',
      idempotencyKey: 'bb1-idem-key-1',
    });
    expect(first.worktreePath).not.toBe(repoDir);
    expect(fs.existsSync(path.join(first.worktreePath, '.git'))).toBe(true);
    expect(ensureSpy).toHaveBeenCalledTimes(1);

    const retry = await provisioner({
      runId: 'run_idem_1',
      label: 'idem-worker',
      projectId: 'proj_alpha',
      provider: 'codex',
      role: 'edit',
      policy: 'workspace',
      network: 'off',
      idempotencyKey: 'bb1-idem-key-1',
    });
    expect(retry.session.id).toBe(first.session.id);
    expect(retry.worktreePath).toBe(first.worktreePath);
    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(managed.list()).toHaveLength(sessionsBefore + 1);
  }, 60_000);

  it('activates startup dispatch reconciliation on NativeHostsManager.start() so interrupted in-flight dispatches become explicit uncertain without blind replay', async () => {
    const { config, root } = testConfig();
    tempDirs.push(root);

    // Boot 1: seed an in-flight submitting/running dispatch simulating an abrupt crash mid-dispatch.
    const manager1 = new NativeHostsManager({
      dataDir: config.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
    });
    await manager1.start();
    const orch1 = manager1.orchestrationV2!;
    const run = orch1.runs.createRun({
      title: 'Crash Recovery Run',
      projectId: 'proj_crash',
      initialStatus: 'running',
    });
    const task = orch1.runs.createTask({
      runId: run.id,
      title: 'Interrupted Task',
      description: 'Crashed while submitting',
    });
    const fakeSession: ManagedSessionLike = {
      id: 'sess-crash-worker-1',
      title: 'Crash Worker',
      provider: 'codex',
      cwd: root,
    };
    const agentId = toPersistentAgentId(fakeSession.id);
    const execId = orch1.ensureExecutionSession(agentId, fakeSession);
    const { dispatch, outboxItem } = orch1.runs.createDispatch({
      runId: run.id,
      taskId: task.id,
      agentId,
      executionSessionId: execId,
      payload: { taskTitle: task.title, managedSessionId: fakeSession.id },
    });
    orch1.outbox.claimByOperationId(outboxItem.operationId, {
      leaseOwner: 'crashed-boot',
      leaseMs: 60_000,
      allowBypassReserved: true,
    });
    orch1.runs.updateExecutionState(dispatch.id, 'running');
    await manager1.stop();

    // Boot 2: fresh NativeHostsManager starts on the same dataDir -> automatically runs reconcileDispatchesOnStartup()!
    const manager2 = new NativeHostsManager({
      dataDir: config.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
    });
    cleanups.push(() => manager2.stop());
    await manager2.start();

    const report = manager2.getStartupDispatchReconciliation();
    expect(report).toBeDefined();
    expect(report!.remainedUncertain).toBeGreaterThanOrEqual(1);
    const reconciledDispatch = manager2.orchestrationV2!.runs.getDispatch(dispatch.id);
    expect(reconciledDispatch?.executionState).toBe('uncertain');
    const uncertainCards = manager2.orchestrationV2!.listUncertainItems();
    expect(uncertainCards.some((card) => card.operationId === outboxItem.operationId)).toBe(true);
  }, 60_000);

  it('blocks queued completion wakes inside onlyIf after grant revocation/expiry/narrowing and delivers metadata-only notifications on the production notify_only route', async () => {
    const { ctx } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;

    // Part A: Grant-hardened queued completion wake via `onlyIf`.
    const coordSession: ManagedSessionLike = {
      id: 'sess-coord-wake-1',
      title: 'Managed Coordinator',
      provider: 'codex',
      cwd: ctx.config.dataDir,
    };
    const coordId = toPersistentAgentId(coordSession.id);
    orch.ensureExecutionSession(coordId, coordSession);
    orch.wakeNegotiator.registerCapability(coordId, {
      mode: 'native_managed',
      metadata: { managedSessionId: coordSession.id },
    });

    const run = orch.runs.createRun({
      title: 'Queued Wake Grant Check Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'running',
    });
    orch.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      maxWakes: 3,
      expiresAt: futureGrantExpiry(),
      autoWakeCoordinator: true,
    });

    // Simulate ManagedSessions queueing the send and evaluating `onlyIf` AFTER the owner revokes the grant.
    const capturedOnlyIf: Array<() => string | undefined> = [];
    const fakeManaged: ManagedWakeTarget = {
      list: () => [coordSession],
      send: async (_id, _input, opts) => {
        if (opts?.onlyIf) capturedOnlyIf.push(opts.onlyIf);
        // Simulate grant revocation occurring while the wake sits in the managed session queue!
        orch.revokeRunGrant(run.id);
        const refusal = opts?.onlyIf?.();
        if (refusal) {
          return { id: 'act_blocked', delivery: 'cancelled', error: refusal };
        }
        return { id: 'act_sent', delivery: 'acknowledged' };
      },
    };

    const wakeAdapter = createManagedWakeDispatchAdapter({
      getManaged: () => fakeManaged,
      getWakeNegotiator: () => orch.wakeNegotiator,
      isRunBlocked: (rid) => orch.isRunStoppedOrPaused(rid),
      isAgentRemoved: (rid, aid) => orch.isAgentRemovedFromRun(rid, aid),
      validateRunGrant: (info) => orch.validateWakeGrant(info.runId, info),
    });

    const { message } = orch.mailbox.send({
      recipientAgentId: coordId,
      senderKind: 'worker',
      senderId: 'agent_worker_1',
      runId: run.id,
      kind: 'worker_done',
      payload: { summary: 'Worker finished' },
    });
    const res = await wakeAdapter.dispatch({
      message,
      capability: orch.wakeNegotiator.resolveCapability(coordId),
    });
    expect(capturedOnlyIf).toHaveLength(1);
    expect(res.outcome).toBe('failed');
    expect(res.detail).toContain('revoked');

    // Re-authorize with autoWakeCoordinator narrowed to false -> blocked before managed.send is even called!
    orch.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      maxWakes: 3,
      expiresAt: futureGrantExpiry(),
      autoWakeCoordinator: false,
    });
    const resNarrowed = await wakeAdapter.dispatch({
      message,
      capability: orch.wakeNegotiator.resolveCapability(coordId),
    });
    expect(resNarrowed.outcome).toBe('failed');
    expect(resNarrowed.detail).toContain('auto-wake');

    // Part B: Production notification-only wake route installed in NativeHostsManager!
    const extAgentId = ensureExternalMcpPrincipalAgent({
      db: orch.db,
      wakeNegotiator: orch.wakeNegotiator,
      principalId: 'aura',
      displayName: 'Aura (External MCP)',
      mode: 'notification_only',
    });
    const notifyRun = orch.runs.createRun({
      title: 'Notify-Only Production Route Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: extAgentId,
      initialStatus: 'running',
    });
    orch.authorizeRunGrant(notifyRun.id, {
      authorizedBy: 'owner',
      maxWakes: 3,
      expiresAt: futureGrantExpiry(),
      autoWakeCoordinator: true,
    });

    const receivedNotices: ExternalWakeNotification[] = [];
    const unsubscribe = ctx.nativeHosts!.registerExternalWakeHandler(extAgentId, (notice) => {
      receivedNotices.push(notice);
      return { delivered: true };
    });
    cleanups.push(async () => unsubscribe());

    const wakeOutcome = await orch.mailbox.enqueueAndDispatch({
      recipientAgentId: extAgentId,
      senderKind: 'worker',
      senderId: 'agent_worker_2',
      runId: notifyRun.id,
      kind: 'worker_done',
      payload: { summary: 'Completed pass; Bearer sk-secret-never-in-notice-1234567890' },
    });

    expect(wakeOutcome.outcome).toBe('notified');
    expect(wakeOutcome.turnExecutionClaimed).toBe(false);
    expect(wakeOutcome.retainedPending).toBe(true);
    expect(receivedNotices).toHaveLength(1);
    expect(receivedNotices[0]).toMatchObject({
      agentId: extAgentId,
      runId: notifyRun.id,
      kind: 'worker_done',
      mode: 'notification_only',
    });
    expect(JSON.stringify(receivedNotices[0])).not.toContain('sk-secret-never-in-notice');
    expect(JSON.stringify(receivedNotices[0])).not.toContain('Completed pass');
    expect(orch.mailbox.getMessage(receivedNotices[0]!.mailboxMessageId)?.status).toBe('pending');
    expect(ctx.nativeHosts!.listExternalWakeNotifications(extAgentId)).toHaveLength(1);
  }, 60_000);

  it('Wave 2 cross-track seams 1-3: queued wake delegates to dispatcher.validateWakeGrant, post-await grant revocation triggers production cleanup rollback, and persisted stop_unconfirmed team fence survives restart', async () => {
    const { ctx, repoDir } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;

    // --- Seam 1: queued wake denied via dispatcher.validateWakeGrant (tool/repo scope + includeCurrentMessageInCap) ---
    const leadSession = ctx.agents.managed!.create({
      idempotencyKey: 'seam1-lead-1',
      provider: 'codex',
      title: 'Seam 1 Lead',
      projectId: 'alpha',
      config: {
        model: 'standin-model-1',
        role: 'coordinate',
        policy: 'review',
        access: 'restricted',
        network: 'off',
        trustRuntime: true,
      },
    });
    const leadId = toPersistentAgentId(leadSession.id);
    const seam1Run = orch.runs.createRun({
      title: 'Seam 1 Wake Grant Delegation Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: leadId,
      initialStatus: 'running',
    });
    orch.authorizeRunGrant(seam1Run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'wake_coordinator'],
      allowedRepos: ['alpha'],
      maxWakes: 1,
      expiresAt: futureGrantExpiry(),
      autoWakeCoordinator: true,
    });

    const { message: firstWake } = orch.mailbox.send({
      recipientAgentId: leadId,
      senderKind: 'worker',
      senderId: 'agent_worker_seam1',
      runId: seam1Run.id,
      kind: 'worker_done',
      payload: { summary: 'Worker 1 settled' },
    });

    // With includeCurrentMessageInCap=true (live wake already enqueued in mailbox), 1st wake passes when repo/tool match.
    expect(
      orch.validateWakeGrant(seam1Run.id, {
        agentId: leadId,
        kind: firstWake.kind,
        senderKind: firstWake.senderKind,
        messageId: firstWake.id,
        includeCurrentMessageInCap: true,
        trustedRepoAliases: ['proj_alpha', 'alpha', repoDir],
      }),
    ).toBeUndefined();

    // Narrow allowedTools to exclude wake/dispatch/check -> dispatcher.validateWakeGrant denies!
    orch.authorizeRunGrant(seam1Run.id, {
      authorizedBy: 'owner',
      allowedTools: ['read_only_audit'],
      allowedRepos: ['alpha'],
      maxWakes: 1,
      expiresAt: futureGrantExpiry(),
      autoWakeCoordinator: true,
    });
    expect(
      orch.validateWakeGrant(seam1Run.id, {
        agentId: leadId,
        kind: firstWake.kind,
        senderKind: firstWake.senderKind,
        messageId: firstWake.id,
        includeCurrentMessageInCap: true,
        trustedRepoAliases: ['proj_alpha', 'alpha', repoDir],
      }),
    ).toMatch(/tool|scope|outside/i);

    // Restore tools, narrow allowedRepos to another repo -> denied!
    orch.authorizeRunGrant(seam1Run.id, {
      authorizedBy: 'owner',
      allowedTools: ['wake_coordinator'],
      allowedRepos: ['proj_other'],
      maxWakes: 1,
      expiresAt: futureGrantExpiry(),
      autoWakeCoordinator: true,
    });
    expect(
      orch.validateWakeGrant(seam1Run.id, {
        agentId: leadId,
        kind: firstWake.kind,
        senderKind: firstWake.senderKind,
        messageId: firstWake.id,
        includeCurrentMessageInCap: true,
        trustedRepoAliases: ['proj_alpha', 'alpha', repoDir],
      }),
    ).toMatch(/repository|scope|outside/i);

    // Restore repo, add a 2nd completion wake exceeding maxWakes=1 -> denied even with includeCurrentMessageInCap=true!
    orch.authorizeRunGrant(seam1Run.id, {
      authorizedBy: 'owner',
      allowedTools: ['wake_coordinator'],
      allowedRepos: ['alpha'],
      maxWakes: 1,
      expiresAt: futureGrantExpiry(),
      autoWakeCoordinator: true,
    });
    const { message: secondWake } = orch.mailbox.send({
      recipientAgentId: leadId,
      senderKind: 'worker',
      senderId: 'agent_worker_seam1b',
      runId: seam1Run.id,
      kind: 'worker_done',
      payload: { summary: 'Worker 2 settled' },
    });
    expect(
      orch.validateWakeGrant(seam1Run.id, {
        agentId: leadId,
        kind: secondWake.kind,
        senderKind: secondWake.senderKind,
        messageId: secondWake.id,
        includeCurrentMessageInCap: true,
        trustedRepoAliases: ['proj_alpha', 'alpha', repoDir],
      }),
    ).toMatch(/wake limit/i);

    // --- Seam 2: post-await grant revocation during provisionScopedWorker triggers production cleanup rollback ---
    const seam2Run = orch.runs.createRun({
      title: 'Seam 2 Provision Rollback Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: leadId,
      initialStatus: 'running',
    });
    orch.authorizeRunGrant(seam2Run.id, {
      authorizedBy: 'owner',
      allowScopedWorkers: true,
      maxAgents: 2,
      expiresAt: futureGrantExpiry(),
    });
    const sessionIdsBefore = new Set(ctx.agents.managed!.list().map((s) => s.id));
    let createdWorktreePath: string | undefined;
    const origEnsure = ctx.worktrees!.ensure.bind(ctx.worktrees!);
    const ensureSpy = vi.spyOn(ctx.worktrees!, 'ensure').mockImplementation(async (input) => {
      const res = await origEnsure(input);
      createdWorktreePath = res.path;
      // Simulate owner revoking the grant mid-provision (after worktree creation, before dispatcher binds worker)!
      orch.revokeRunGrant(seam2Run.id);
      return res;
    });

    await expect(
      orch.provisionScopedWorker(seam2Run.id, {
        label: 'Revoked Mid Provision',
        provider: 'codex',
        role: 'edit',
      }),
    ).rejects.toThrow(/revoked/i);
    ensureSpy.mockRestore();

    // Verify cleanup callback withdrew the newly created managed session AND discarded its git worktree on disk!
    const sessionIdsAfter = new Set(ctx.agents.managed!.list().map((s) => s.id));
    expect([...sessionIdsAfter]).toEqual([...sessionIdsBefore]);
    expect(createdWorktreePath).toBeTruthy();
    expect(fs.existsSync(createdWorktreePath!)).toBe(false);
    expect(orch.listRunAgents(seam2Run.id)).toEqual([]);

    // --- Seam 3: NativeHostsManager restarts with persisted TeamEngineExclusionGuard keeping stop_unconfirmed fenced ---
    const seam3DataDir = path.join(path.dirname(repoDir), 'seam3-restart-data');
    fs.mkdirSync(seam3DataDir, { recursive: true });
    const guard1 = new TeamEngineExclusionGuard();
    const mgr1 = new NativeHostsManager({
      dataDir: seam3DataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      ownerApprovalToken: () => 'seam3-owner-token',
    });
    mgr1.bindLiveOrchestrationDeps({
      engineGuard: guard1,
      getManaged: () => ({
        list: () => [{ id: 'sess-seam3', title: 'Seam 3 Worker', provider: 'codex', cwd: repoDir }],
        send: async () => ({ id: 'act-seam3', delivery: 'acknowledged' }),
        interrupt: async () => {
          throw new Error('simulated interrupt timeout for stop_unconfirmed');
        },
      }),
    });
    await mgr1.start();
    cleanups.push(async () => mgr1.stop());
    const orch1 = mgr1.orchestrationV2!;
    const seam3Session: ManagedSessionLike = {
      id: 'sess-seam3',
      title: 'Seam 3 Worker',
      provider: 'codex',
      cwd: repoDir,
    };
    syncManagedAgentsToRegistry({
      db: orch1.db,
      wakeNegotiator: orch1.wakeNegotiator,
      sessions: [seam3Session],
    });
    const workerId = toPersistentAgentId('sess-seam3');
    const seam3Run = orch1.runs.createRun({
      title: 'Seam 3 Persisted Stop Unconfirmed Fence Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: workerId,
      initialStatus: 'pending',
    });
    orch1.bindRunToTeam(seam3Run.id, 'team-seam3');
    orch1.authorizeRunGrant(seam3Run.id, {
      authorizedBy: 'owner',
      allowedAgentIds: [workerId],
      attachAgentIds: [workerId],
      expiresAt: futureGrantExpiry(),
    });
    orch1.attachExistingAgent(seam3Run.id, {
      agentId: workerId,
      attachedBy: 'owner',
      worktreePath: repoDir,
    });
    orch1.startRun(seam3Run.id);
    const task3 = orch1.runs.createTask({
      runId: seam3Run.id,
      projectId: 'proj_alpha',
      title: 'In-flight task',
      description: 'Active work',
      assignedAgentId: workerId,
    });
    const execSessId = orch1.ensureExecutionSession(workerId, {
      id: 'sess-seam3',
      title: 'Seam 3 Worker',
      provider: 'codex',
      cwd: repoDir,
    });
    // Record an active dispatch that fails interrupt confirmation on stopRun -> stop_unconfirmed fence persisted in SQLite!
    orch1.runs.createDispatch({
      runId: seam3Run.id,
      taskId: task3.id,
      agentId: workerId,
      executionSessionId: execSessId,
      operationId: 'op_seam3_active',
      resultState: 'dispatched',
    });
    const stopRes = await orch1.stopRun(seam3Run.id, { reason: 'owner stop while interrupt fails' });
    expect(stopRes.stopState).toBe('stop_unconfirmed');
    expect(guard1.ownerOf('team-seam3')).toMatchObject({
      teamId: 'team-seam3',
      engine: 'v2',
      runId: seam3Run.id,
      custodyState: 'stop_unconfirmed',
    });
    await mgr1.stop();

    // Restart with a brand-new NativeHostsManager and brand-new in-memory TeamEngineExclusionGuard!
    const guard2 = new TeamEngineExclusionGuard();
    const mgr2 = new NativeHostsManager({
      dataDir: seam3DataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      ownerApprovalToken: () => 'seam3-owner-token',
    });
    await mgr2.start();
    cleanups.push(async () => mgr2.stop());
    // Bind engineGuard AFTER start() to prove late bindLiveOrchestrationDeps hydrates SQLite fences too!
    mgr2.bindLiveOrchestrationDeps({ engineGuard: guard2 });

    expect(guard2.ownerOf('team-seam3')).toMatchObject({
      teamId: 'team-seam3',
      engine: 'v2',
      runId: seam3Run.id,
      custodyState: 'stop_unconfirmed',
    });
    expect(guard2.isOwnedByOther('team-seam3', 'legacy')).toBe(true);
    expect(() => guard2.assertAvailable('team-seam3', 'legacy')).toThrow(/unconfirmed-stop|orchestration v2 run/i);
  }, 60_000);

  it('BB-1 autonomous native C2 E2E: click-equivalent Start kicks off scoped Lead through HostTool boundary, Lead creates & dispatches 2 parallel isolated workers, receives worker_done wakes, and acks strictly run-scoped updates with ZERO manual task/dispatch HTTP POSTs', async () => {
    const { ctx, app, repoDir, standIn, actHeaders } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;

    // 1. Create Draft with objective + scoped native Lead -> ZERO auto-turn!
    const created = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'BB-1 Autonomous Native Lead Run',
        objective: 'Split work into two independent parallel tasks and integrate results.',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'auto-lead', provider: 'codex' },
      },
      actHeaders,
    );
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    const runId = created.json.run.id as string;
    const leadAgentId = created.json.leadAgentId as string;
    const leadBinding = orch.getRunAgentBinding(runId, leadAgentId)!;
    const leadSession = ctx.agents.managed!.get(leadBinding.managedSessionId);
    expect(standIn.calls).toHaveLength(0);

    // While Draft (pending): Lead gets ZERO Swarm Lead HostTools and kickoff refuses cleanly with 0 turns!
    expect(ctx.nativeHosts!.swarmLeadTools(leadSession)).toEqual([]);
    const draftKickoff = await ctx.nativeHosts!.kickoffRunLead(runId);
    expect(draftKickoff.ok).toBe(false);
    expect(draftKickoff.state).toBe('refused');
    expect(standIn.calls).toHaveLength(0);

    // 2. Authorize finite RunGrant -> STILL ZERO Draft turns!
    const granted = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/grant`,
      {
        allowedTools: ['read_file', 'edit_worktree', 'run_targeted_tests', 'create_review_note', 'dispatch_task', 'check_updates', 'ack_updates'],
        allowedRepos: ['alpha'],
        maxAgents: 6,
        maxParallel: 4,
        maxDispatches: 6,
        maxWakes: 6,
        expiresAt: futureGrantExpiry(45),
        allowScopedWorkers: true,
        autoWakeCoordinator: true,
      },
      actHeaders,
    );
    expect(granted.status, JSON.stringify(granted.json)).toBe(200);
    expect(standIn.calls).toHaveLength(0);

    // 3. Click-equivalent Start -> transition to running AUTOMATICALLY triggers durable idempotent Lead kickoff!
    const started = await call(app, 'PATCH', `/api/native-hosts/swarm/runs/${runId}`, { status: 'running' }, actHeaders);
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    expect(started.json.run.status).toBe('running');
    const kickoff = started.json.kickoff;
    expect(kickoff, JSON.stringify(started.json)).toBeDefined();
    expect(kickoff.ok, JSON.stringify(kickoff)).toBe(true);
    expect(kickoff.state).toBe('committed');
    expect(kickoff.turnExecutionClaimed).toBe(true);
    expect(kickoff.sendActionId).toBeTruthy();

    // While kickoff turn is live, Complete MUST refuse with ACTIVE_CUSTODY_PRESENT!
    const completeWhileLive = await call(app, 'PATCH', `/api/native-hosts/swarm/runs/${runId}`, { status: 'completed' }, actHeaders);
    expect(completeWhileLive.status).toBe(409);
    expect(completeWhileLive.json.error).toMatch(/ACTIVE_CUSTODY_PRESENT/i);

    // 4. Stand-in native Lead receives kickoff turn WITH all 5 production Swarm Lead HostTools!
    const leadKickoffTurn = await waitFor(() => standIn.calls.find((c) => c.spec.osId === leadSession.id));
    expect(leadKickoffTurn.spec.text).toContain(runId);
    expect(leadKickoffTurn.spec.text).toContain('Split work into two independent parallel tasks');
    expect(leadKickoffTurn.spec.text).toContain('swarm_dispatch_task');
    const hostTools = leadKickoffTurn.spec.hostTools!;
    expect(hostTools).toBeDefined();
    const toolNames = hostTools.specs.map((s) => s.name);
    expect(toolNames).toEqual(
      expect.arrayContaining([
        'swarm_run_status',
        'swarm_create_task',
        'swarm_dispatch_task',
        'swarm_check_updates',
        'swarm_ack_updates',
      ]),
    );

    // Lead inspects status through HostTool boundary.
    const statusRes = await hostTools.call('swarm_run_status', {}, { callId: 'lead-call-status-1' });
    expect(statusRes.success).toBe(true);
    const statusJson = JSON.parse(statusRes.text);
    expect(statusJson.ok).toBe(true);
    expect(statusJson.run.id).toBe(runId);
    expect(statusJson.tasks).toEqual([]);

    // Lead cannot target another run or project via strict schema.
    const crossScopeAttempt = await hostTools.call(
      'swarm_create_task',
      { title: 'Cross Scope Attempt', projectId: 'proj_other', runId: 'run_other' },
      { callId: 'lead-call-cross-1' },
    );
    expect(crossScopeAttempt.success).toBe(false);

    // Lead creates 2 parallel tasks strictly through swarm_create_task (ZERO owner HTTP POSTs to /tasks!).
    const t1Call = await hostTools.call(
      'swarm_create_task',
      { title: 'Parallel Worker Task A', description: 'Implement module A.', priority: 'high' },
      { callId: 'lead-call-task-1' },
    );
    expect(t1Call.success).toBe(true);
    const t1Json = JSON.parse(t1Call.text);
    expect(t1Json.ok).toBe(true);
    expect(t1Json.task.runId).toBe(runId);
    expect(t1Json.task.projectId).toBe('proj_alpha');
    const taskAId = t1Json.task.id as string;

    // Exact callId retry replays idempotently without creating a duplicate task!
    const t1Replay = await hostTools.call(
      'swarm_create_task',
      { title: 'Parallel Worker Task A', description: 'Implement module A.', priority: 'high' },
      { callId: 'lead-call-task-1' },
    );
    expect(JSON.parse(t1Replay.text)).toMatchObject({ ok: true, replayed: true, task: { id: taskAId } });

    const t2Call = await hostTools.call(
      'swarm_create_task',
      { title: 'Parallel Worker Task B', description: 'Implement module B.', priority: 'medium' },
      { callId: 'lead-call-task-2' },
    );
    const t2Json = JSON.parse(t2Call.text);
    expect(t2Json.ok).toBe(true);
    const taskBId = t2Json.task.id as string;
    expect(orch.runs.listTasks(runId)).toHaveLength(2);

    // Lead dispatches BOTH tasks in parallel strictly through swarm_dispatch_task (ZERO owner HTTP POSTs to /dispatch!).
    const [d1Call, d2Call] = await Promise.all([
      hostTools.call('swarm_dispatch_task', { taskId: taskAId, label: 'worker-a', role: 'edit' }, { callId: 'lead-call-disp-1' }),
      hostTools.call('swarm_dispatch_task', { taskId: taskBId, label: 'worker-b', role: 'edit' }, { callId: 'lead-call-disp-2' }),
    ]);
    const d1Json = JSON.parse(d1Call.text);
    const d2Json = JSON.parse(d2Call.text);
    expect(d1Json.ok, d1Call.text).toBe(true);
    expect(d2Json.ok, d2Call.text).toBe(true);
    expect(d1Json.lifecycleKind).toBe('scoped_worker');
    expect(d2Json.lifecycleKind).toBe('scoped_worker');
    expect(d1Json.managedSessionId).not.toBe(d2Json.managedSessionId);
    expect(d1Json.worktreePath).not.toBe(d2Json.worktreePath);
    expect(d1Json.worktreePath).not.toBe(repoDir);
    expect(d2Json.worktreePath).not.toBe(repoDir);
    expect(fs.existsSync(path.join(d1Json.worktreePath, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(d2Json.worktreePath, '.git'))).toBe(true);
    // Each worker keeps to its own worktree (checked above); its access is the app's for a new agent (2026-12-09).
    expect(ctx.agents.managed!.get(d1Json.managedSessionId).config).toMatchObject({ access: 'standard', network: 'on' });
    expect(ctx.agents.managed!.get(d2Json.managedSessionId).config).toMatchObject({ access: 'standard', network: 'on' });

    // Lead concludes its initial kickoff turn while both workers execute in parallel.
    leadKickoffTurn.reply('Created and dispatched both parallel tasks.');

    // 5. Both isolated workers run in parallel and NEVER receive Swarm Lead tools!
    const workerTurnA = await waitFor(() => standIn.calls.find((c) => c.spec.osId === d1Json.managedSessionId));
    const workerTurnB = await waitFor(() => standIn.calls.find((c) => c.spec.osId === d2Json.managedSessionId));
    const workerATools = workerTurnA.spec.hostTools?.specs.map((s) => s.name) ?? [];
    const workerBTools = workerTurnB.spec.hostTools?.specs.map((s) => s.name) ?? [];
    // (since 2026-12-09 every bound agent has the review tools, verdicts and findings; never the Lead's)
    const leadOnly = new Set<string>(SWARM_LEAD_TOOL_NAMES);
    expect(workerATools.some((n) => leadOnly.has(n))).toBe(false);
    expect(workerBTools.some((n) => leadOnly.has(n))).toBe(false);

    // Seed an unrelated run's pending mailbox message addressed to the SAME Lead to prove strict run isolation!
    const otherRun = orch.runs.createRun({
      title: 'Other Isolated Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: leadAgentId,
      initialStatus: 'running',
    });
    const { message: otherRunMsg } = orch.mailbox.send({
      recipientAgentId: leadAgentId,
      senderKind: 'worker',
      senderId: 'agent_worker_other',
      runId: otherRun.id,
      kind: 'worker_done',
      payload: { summary: 'Secret update from another run — must NEVER leak' },
    });

    // Both parallel workers finish -> automatic worker_done wakes deliver to Lead!
    workerTurnA.reply('Worker A finished module A.');
    workerTurnB.reply('Worker B finished module B.');

    await waitFor(
      () => (
        orch.runs.getTask(taskAId)?.status === 'completed'
        && orch.runs.getTask(taskBId)?.status === 'completed'
          ? true
          : undefined
      ),
      60_000,
    );

    const leadWakeTurn = await waitFor(
      () => standIn.calls.find(
        (c) => c.spec.osId === leadSession.id && c.spec.text.includes('worker_done'),
      ),
      60_000,
    );
    const wakeTools = leadWakeTurn.spec.hostTools!;
    expect(wakeTools.specs.map((s) => s.name)).toContain('swarm_check_updates');

    // Lead pulls run-scoped updates: MUST see only runId updates, NEVER otherRunMsg!
    const updatesRes = await wakeTools.call('swarm_check_updates', { includeDelivered: true }, { callId: 'lead-call-check-1' });
    const updatesJson = JSON.parse(updatesRes.text);
    expect(updatesJson.ok).toBe(true);
    expect(updatesJson.messages.length).toBeGreaterThanOrEqual(1);
    expect(updatesJson.messages.every((m: { runId?: string }) => m.runId === runId)).toBe(true);
    expect(updatesJson.messages.some((m: { id: string }) => m.id === otherRunMsg.id)).toBe(false);

    // Cross-run ack attempt MUST refuse FORBIDDEN and leave otherRunMsg pending!
    const crossAckRes = await wakeTools.call(
      'swarm_ack_updates',
      { messageIds: [otherRunMsg.id] },
      { callId: 'lead-call-ack-cross' },
    );
    expect(JSON.parse(crossAckRes.text)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(orch.mailbox.getMessage(otherRunMsg.id)?.status).toBe('pending');

    // Acking own run's messages succeeds!
    const ownIds = updatesJson.messages.map((m: { id: string }) => m.id);
    const ownAckRes = await wakeTools.call(
      'swarm_ack_updates',
      { messageIds: ownIds },
      { callId: 'lead-call-ack-own' },
    );
    const ownAckJson = JSON.parse(ownAckRes.text);
    expect(ownAckJson.ok).toBe(true);
    expect(ownAckJson.acknowledgedIds).toEqual(ownIds);

    leadWakeTurn.reply('Both parallel worker updates acknowledged and verified.');
  }, 180_000);

  it('supports UI DEFAULT_GRANT_TOOLS seamlessly and enforces live PauseControl and narrowed/revoked RunGrants fail-closed inside Lead tools and kickoff', async () => {
    const { ctx, app, standIn, actHeaders } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;

    const created = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'UI Default Grant & Pause Enforcement Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'ui-lead', provider: 'codex' },
      },
      actHeaders,
    );
    const runId = created.json.run.id as string;
    const leadAgentId = created.json.leadAgentId as string;
    const leadBinding = orch.getRunAgentBinding(runId, leadAgentId)!;
    const leadSession = ctx.agents.managed!.get(leadBinding.managedSessionId);

    // The DEFAULT_GRANT_TOOLS of the old Swarm deck (client/src/panels/swarm/types.ts, removed 2026-12-09) + finite expiresAt.
    const granted = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/grant`,
      {
        allowedTools: [
          'read_file',
          'edit_worktree',
          'run_targeted_tests',
          'create_review_note',
          'dispatch_task',
          'create_task',
          'provision_worker',
        ],
        allowedRepos: ['alpha'],
        maxAgents: 4,
        maxDispatches: 4,
        expiresAt: futureGrantExpiry(45),
        allowScopedWorkers: true,
        autoWakeCoordinator: true,
      },
      actHeaders,
    );
    expect(granted.status, JSON.stringify(granted.json)).toBe(200);
    // Global PauseControl active -> Start transitions run but automatic kickoff refuses cleanly without sending or locking outbox!
    await ctx.pause.setLevel('hold', 'owner');
    const started = await call(app, 'PATCH', `/api/native-hosts/swarm/runs/${runId}`, { status: 'running' }, actHeaders);
    expect(started.status).toBe(200);
    expect(started.json.kickoff).toMatchObject({ ok: false, state: 'refused', code: 'PAUSED', turnExecutionClaimed: false });
    const pausedKickoff = await ctx.nativeHosts!.kickoffRunLead(runId);
    expect(pausedKickoff).toMatchObject({ ok: false, state: 'refused', code: 'PAUSED', turnExecutionClaimed: false });
    expect(standIn.calls).toHaveLength(0);

    // Unpause -> kickoff succeeds cleanly!
    await ctx.pause.setLevel('off', 'owner');
    const kickoff = await ctx.nativeHosts!.kickoffRunLead(runId);
    expect(kickoff).toMatchObject({ ok: true, state: 'committed', turnExecutionClaimed: true });

    const leadTurn = await waitFor(() => standIn.calls.find((c) => c.spec.osId === leadSession.id));
    const tools = leadTurn.spec.hostTools!;

    // Under UI DEFAULT_GRANT_TOOLS, Lead can inspect, create task, and dispatch task cleanly!
    const createdTask = JSON.parse((await tools.call('swarm_create_task', { title: 'UI Default Task' }, { callId: 'ui-t1' })).text);
    expect(createdTask.ok).toBe(true);
    const dispatched = JSON.parse((await tools.call('swarm_dispatch_task', { taskId: createdTask.task.id }, { callId: 'ui-d1' })).text);
    expect(dispatched.ok, JSON.stringify(dispatched)).toBe(true);

    // Mid-turn PauseControl -> tool refuses PAUSED without mutating state!
    await ctx.pause.setLevel('hold', 'owner');
    const tasksBeforePause = orch.runs.listTasks(runId).length;
    const pausedCreate = JSON.parse((await tools.call('swarm_create_task', { title: 'Blocked While Paused' }, { callId: 'ui-t2' })).text);
    expect(pausedCreate).toMatchObject({ ok: false, code: 'PAUSED' });
    expect(orch.runs.listTasks(runId)).toHaveLength(tasksBeforePause);
    await ctx.pause.setLevel('off', 'owner');

    // P1-1 RED->GREEN: Unchecking orchestration tools (leaving only worker file tools) MUST refuse swarm_create_task & swarm_dispatch_task!
    const agentsBeforeDeniedDispatch = orch.listRunAgents(runId).length;
    orch.authorizeRunGrant(runId, {
      authorizedBy: 'owner',
      allowedTools: ['read_file', 'edit_worktree', 'run_targeted_tests', 'create_review_note'],
      allowedRepos: ['alpha'],
      maxAgents: 4,
      maxDispatches: 4,
      expiresAt: futureGrantExpiry(45),
      allowScopedWorkers: true,
    });
    const noOrchCreate = JSON.parse((await tools.call('swarm_create_task', { title: 'Blocked Without Create Tool' }, { callId: 'ui-no-orch-t' })).text);
    expect(noOrchCreate).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    const noOrchDispatch = JSON.parse((await tools.call('swarm_dispatch_task', { taskId: createdTask.task.id }, { callId: 'ui-no-orch-d' })).text);
    expect(noOrchDispatch).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    expect(orch.listRunAgents(runId)).toHaveLength(agentsBeforeDeniedDispatch);
    expect(orch.runs.listTasks(runId)).toHaveLength(tasksBeforePause);

    // Narrow grant to read_only_audit -> swarm_create_task & swarm_dispatch_task refuse AUTHORITY_DENIED!
    orch.authorizeRunGrant(runId, {
      authorizedBy: 'owner',
      allowedTools: ['read_only_audit'],
      allowedRepos: ['alpha'],
      expiresAt: futureGrantExpiry(45),
    });
    const narrowedCreate = JSON.parse((await tools.call('swarm_create_task', { title: 'Blocked Narrow' }, { callId: 'ui-t3' })).text);
    expect(narrowedCreate).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    expect(orch.runs.listTasks(runId)).toHaveLength(tasksBeforePause);

    // Revoke grant -> even swarm_run_status refuses AUTHORITY_DENIED!
    orch.revokeRunGrant(runId);
    const revokedStatus = JSON.parse((await tools.call('swarm_run_status', {}, { callId: 'ui-s2' })).text);
    expect(revokedStatus).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });

    leadTurn.reply('Stopped after refusal.');
  }, 60_000);

  it('proves kickoff idempotency (single-flight & repeat = already_kicked_off with 0 duplicates) and startup crash reconciliation of interrupted submitting kickoffs (uncertain without blind resend; committed when actionOutcome confirms)', async () => {
    const { ctx, app, standIn, actHeaders } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;

    // Part 1: Idempotency (concurrent & repeat kickoff -> 1 turn only).
    const created = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'Kickoff Idempotency Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'idem-lead', provider: 'codex' },
      },
      actHeaders,
    );
    const runId = created.json.run.id as string;
    const leadAgentId = created.json.leadAgentId as string;
    const leadBinding = orch.getRunAgentBinding(runId, leadAgentId)!;
    orch.authorizeRunGrant(runId, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      expiresAt: futureGrantExpiry(45),
    });
    orch.startRun(runId);

    const [k1, k2] = await Promise.all([
      ctx.nativeHosts!.kickoffRunLead(runId),
      ctx.nativeHosts!.kickoffRunLead(runId),
    ]);
    expect(k1.ok).toBe(true);
    expect(k2.ok).toBe(true);
    expect([k1.state, k2.state].sort()).toEqual(['already_kicked_off', 'committed']);

    const k3 = await ctx.nativeHosts!.kickoffRunLead(runId);
    expect(k3).toMatchObject({ ok: true, state: 'already_kicked_off', turnExecutionClaimed: false });

    const leadTurn = await waitFor(() => standIn.calls.find((c) => c.spec.osId === leadBinding.managedSessionId));
    expect(standIn.calls.filter((c) => c.spec.osId === leadBinding.managedSessionId)).toHaveLength(1);
    leadTurn.reply('Idempotent kickoff complete.');

    // Part 2: Crash recovery — interrupted 'submitting' kickoff without confirmed outcome -> 'uncertain' WITHOUT blind resend!
    const { config: cfgUnconfirmed, root: rootUnconfirmed } = testConfig();
    tempDirs.push(rootUnconfirmed);
    const mgrU1 = new NativeHostsManager({
      dataDir: cfgUnconfirmed.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
    });
    await mgrU1.start();
    const orchU1 = mgrU1.orchestrationV2!;
    const leadSessionFake: ManagedSessionLike = {
      id: 'sess-crash-lead-1',
      title: 'Crash Lead',
      provider: 'codex',
      cwd: rootUnconfirmed,
    };
    const crashLeadId = toPersistentAgentId(leadSessionFake.id);
    syncManagedAgentsToRegistry({ db: orchU1.db, wakeNegotiator: orchU1.wakeNegotiator, sessions: [leadSessionFake] });
    const crashRun = orchU1.runs.createRun({
      title: 'Interrupted Kickoff Run',
      projectId: 'proj_crash',
      coordinatorAgentId: crashLeadId,
      initialStatus: 'running',
    });
    orchU1.authorizeRunGrant(crashRun.id, {
      authorizedBy: 'owner',
      expiresAt: futureGrantExpiry(45),
    });
    const opIdU = `kickoff:${crashRun.id}`;
    orchU1.outbox.enqueue({
      operationId: opIdU,
      orderingScope: opIdU,
      kind: 'mailbox_wake',
      requiresConservativeReconciliation: true,
      payloadJson: JSON.stringify({ kind: 'lead_kickoff', runId: crashRun.id, leadAgentId: crashLeadId }),
    });
    orchU1.outbox.claimByOperationId(opIdU, {
      leaseOwner: 'crashed-boot',
      leaseMs: 60_000,
      allowBypassReserved: true,
    });
    orchU1.db.transaction((raw) => {
      raw
        .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(
          `orch_v2:kickoff:${crashRun.id}`,
          JSON.stringify({
            runId: crashRun.id,
            operationId: opIdU,
            idempotencyKey: `swarm-v2:kickoff:${crashRun.id}`,
            leadAgentId: crashLeadId,
            managedSessionId: leadSessionFake.id,
            mode: 'native_managed',
            state: 'submitting',
            startedAt: new Date().toISOString(),
          }),
        );
    });
    await mgrU1.stop();

    const sendSpyUnconfirmed = vi.fn(async () => ({ id: 'should-never-send', delivery: 'acknowledged' }));
    const mgrU2 = new NativeHostsManager({
      dataDir: cfgUnconfirmed.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      liveOrchestrationDeps: {
        getManaged: () => ({
          list: () => [leadSessionFake],
          send: sendSpyUnconfirmed,
          sendActionId: () => undefined,
          actionOutcome: () => undefined,
        }),
      },
    });
    cleanups.push(() => mgrU2.stop());
    await mgrU2.start();

    expect(mgrU2.getStartupKickoffReconciliation()?.markedUncertain).toBeGreaterThanOrEqual(1);
    expect(mgrU2.getKickoffRecord(crashRun.id)?.state).toBe('uncertain');
    expect(mgrU2.orchestrationV2!.outbox.getByOperationId(opIdU)?.state).toBe('uncertain');
    expect(mgrU2.orchestrationV2!.listUncertainItems().some((c) => c.operationId === opIdU)).toBe(true);
    expect(sendSpyUnconfirmed).not.toHaveBeenCalled();

    // Retry kickoffRunLead after uncertain -> refuses blind resend!
    const retryUncertain = await mgrU2.kickoffRunLead(crashRun.id);
    expect(retryUncertain).toMatchObject({ ok: false, state: 'uncertain', turnExecutionClaimed: false });
    expect(sendSpyUnconfirmed).not.toHaveBeenCalled();

    // Part 3: Crash recovery — interrupted 'submitting' kickoff WHERE actionOutcome confirms finished -> 'committed' WITHOUT resend!
    const { config: cfgConfirmed, root: rootConfirmed } = testConfig();
    tempDirs.push(rootConfirmed);
    const mgrC1 = new NativeHostsManager({
      dataDir: cfgConfirmed.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
    });
    await mgrC1.start();
    const orchC1 = mgrC1.orchestrationV2!;
    const leadSessionC: ManagedSessionLike = {
      id: 'sess-crash-lead-confirmed',
      title: 'Confirmed Lead',
      provider: 'codex',
      cwd: rootConfirmed,
    };
    const leadIdC = toPersistentAgentId(leadSessionC.id);
    syncManagedAgentsToRegistry({ db: orchC1.db, wakeNegotiator: orchC1.wakeNegotiator, sessions: [leadSessionC] });
    const confirmedRun = orchC1.runs.createRun({
      title: 'Confirmed Kickoff Recovery Run',
      projectId: 'proj_crash',
      coordinatorAgentId: leadIdC,
      initialStatus: 'running',
    });
    orchC1.authorizeRunGrant(confirmedRun.id, {
      authorizedBy: 'owner',
      expiresAt: futureGrantExpiry(45),
    });
    const opIdC = `kickoff:${confirmedRun.id}`;
    orchC1.outbox.enqueue({
      operationId: opIdC,
      orderingScope: opIdC,
      kind: 'mailbox_wake',
      requiresConservativeReconciliation: true,
      payloadJson: JSON.stringify({ kind: 'lead_kickoff', runId: confirmedRun.id, leadAgentId: leadIdC }),
    });
    orchC1.outbox.claimByOperationId(opIdC, {
      leaseOwner: 'crashed-boot',
      leaseMs: 60_000,
      allowBypassReserved: true,
    });
    orchC1.db.transaction((raw) => {
      raw
        .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(
          `orch_v2:kickoff:${confirmedRun.id}`,
          JSON.stringify({
            runId: confirmedRun.id,
            operationId: opIdC,
            idempotencyKey: `swarm-v2:kickoff:${confirmedRun.id}`,
            leadAgentId: leadIdC,
            managedSessionId: leadSessionC.id,
            mode: 'native_managed',
            state: 'submitting',
            sendActionId: 'act_kickoff_confirmed_1',
            startedAt: new Date().toISOString(),
          }),
        );
    });
    await mgrC1.stop();

    const sendSpyConfirmed = vi.fn(async () => ({ id: 'should-never-resend', delivery: 'acknowledged' }));
    const mgrC2 = new NativeHostsManager({
      dataDir: cfgConfirmed.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      liveOrchestrationDeps: {
        getManaged: () => ({
          list: () => [leadSessionC],
          send: sendSpyConfirmed,
          sendActionId: (key) => (key === `swarm-v2:kickoff:${confirmedRun.id}` ? 'act_kickoff_confirmed_1' : undefined),
          actionOutcome: (actionId) => (
            actionId === 'act_kickoff_confirmed_1'
              ? {
                  action: {
                    id: 'act_kickoff_confirmed_1',
                    sessionId: leadSessionC.id,
                    delivery: 'acknowledged',
                    terminalResult: { state: 'finished' },
                  },
                  settled: true,
                  uncertain: false,
                }
              : undefined
          ),
        }),
      },
    });
    cleanups.push(() => mgrC2.stop());
    await mgrC2.start();

    expect(mgrC2.getStartupKickoffReconciliation()?.committed).toBeGreaterThanOrEqual(1);
    expect(mgrC2.getKickoffRecord(confirmedRun.id)).toMatchObject({
      state: 'committed',
      sendActionId: 'act_kickoff_confirmed_1',
    });
    expect(mgrC2.orchestrationV2!.outbox.getByOperationId(opIdC)?.state).toBe('completed');
    const afterReconcile = await mgrC2.kickoffRunLead(confirmedRun.id);
    expect(afterReconcile).toMatchObject({ ok: true, state: 'already_kicked_off', sendActionId: 'act_kickoff_confirmed_1' });
    expect(sendSpyConfirmed).not.toHaveBeenCalled();
  }, 60_000);

  it('interrupts live Lead kickoff honestly on Stop Run and blocks subsequent Lead tool calls, dispatches, and wakes', async () => {
    const { ctx, app, standIn, actHeaders } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;

    const created = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'Stop During Live Kickoff Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'stop-lead', provider: 'codex' },
      },
      actHeaders,
    );
    const runId = created.json.run.id as string;
    const leadAgentId = created.json.leadAgentId as string;
    const leadBinding = orch.getRunAgentBinding(runId, leadAgentId)!;
    const leadSession = ctx.agents.managed!.get(leadBinding.managedSessionId);

    orch.authorizeRunGrant(runId, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'create_task', 'check_updates', 'ack_updates'],
      expiresAt: futureGrantExpiry(45),
      allowScopedWorkers: true,
      autoWakeCoordinator: true,
    });
    orch.startRun(runId);

    const kickoff = await ctx.nativeHosts!.kickoffRunLead(runId);
    expect(kickoff).toMatchObject({ ok: true, state: 'committed', turnExecutionClaimed: true });

    const liveTurn = await waitFor(() => standIn.calls.find((c) => c.spec.osId === leadSession.id));
    const tools = liveTurn.spec.hostTools!;

    // Stop Run while Lead kickoff is actively running!
    const stopped = await call(app, 'POST', `/api/native-hosts/swarm/runs/${runId}/stop`, { reason: 'Owner stopped during kickoff' }, actHeaders);
    expect(stopped.status, JSON.stringify(stopped.json)).toBe(200);
    expect(stopped.json.result.stopState).toBe('stopped');
    expect(stopped.json.result.interruptedSessionIds).toContain(leadSession.id);
    expect(stopped.json.result.interruptedAgentIds).toContain(leadAgentId);

    // Every Swarm Lead tool call MUST now refuse fail-closed without mutating state!
    for (const [name, args] of [
      ['swarm_run_status', {}],
      ['swarm_create_task', { title: 'After Stop Task' }],
      ['swarm_dispatch_task', { taskId: 'task_missing' }],
      ['swarm_check_updates', {}],
      ['swarm_ack_updates', { messageIds: ['mail_missing'] }],
    ] as const) {
      const res = JSON.parse((await tools.call(name, args, { callId: `after-stop-${name}` })).text);
      expect(res.ok, `${name} should fail closed after Stop`).toBe(false);
      expect(res.code).toBe('CONFLICT');
    }
    expect(orch.runs.listTasks(runId)).toEqual([]);
    expect(ctx.nativeHosts!.swarmLeadTools(leadSession)).toEqual([]);

    // Subsequent kickoffRunLead refuses cleanly with 0 new sends!
    const kickoffAfterStop = await ctx.nativeHosts!.kickoffRunLead(runId);
    expect(kickoffAfterStop).toMatchObject({ ok: false, state: 'refused', code: 'CONFLICT', turnExecutionClaimed: false });
    expect(standIn.calls.filter((c) => c.spec.osId === leadSession.id)).toHaveLength(1);
  }, 60_000);

  it('delivers run-scoped notification_only pull kickoff for external MCP Leads (zero managed Lead turn) and keeps orchestrationV2 OFF completely unchanged', async () => {
    const { ctx, app, repoDir, standIn, actHeaders } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;

    const extLeadId = ensureExternalMcpPrincipalAgent({
      db: orch.db,
      wakeNegotiator: orch.wakeNegotiator,
      principalId: 'aura',
      displayName: 'Aura (External Lead)',
      mode: 'notification_only',
    });

    const created = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'External MCP Pull Kickoff Run',
        objective: 'External Lead pulls kickoff notice and dispatches scoped worker.',
        projectId: 'alpha',
        coordinatorAgentId: extLeadId,
        initialStatus: 'pending',
      },
      actHeaders,
    );
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    const runId = created.json.run.id as string;

    orch.authorizeRunGrant(runId, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['alpha'],
      maxAgents: 3,
      maxDispatches: 3,
      maxWakes: 3,
      expiresAt: futureGrantExpiry(45),
      allowScopedWorkers: true,
      autoWakeCoordinator: true,
    });
    const task = orch.runs.createTask({
      runId,
      projectId: 'proj_alpha',
      title: 'External-Dispatched Task',
      description: 'Dispatched by external Lead after pulling kickoff notice.',
    });

    const receivedNotices: ExternalWakeNotification[] = [];
    const unsub = ctx.nativeHosts!.registerExternalWakeHandler(extLeadId, (notice) => {
      receivedNotices.push(notice);
      return { delivered: true };
    });
    cleanups.push(async () => unsub());

    // Start automatically triggers external Lead kickoff -> metadata-only notification_only wake + run-scoped mailbox wake_notice, ZERO managed turn!
    const started = await call(app, 'PATCH', `/api/native-hosts/swarm/runs/${runId}`, { status: 'running' }, actHeaders);
    expect(started.status).toBe(200);
    const kickoff = started.json.kickoff;
    expect(kickoff).toMatchObject({
      ok: true,
      state: 'notified_for_pull',
      runId,
      leadAgentId: extLeadId,
      mode: 'notification_only',
      turnExecutionClaimed: false,
      retainedPending: true,
    });
    expect(kickoff.mailboxMessageId).toBeTruthy();
    expect(standIn.calls).toHaveLength(0);
    expect(receivedNotices).toHaveLength(1);
    expect(receivedNotices[0]).toMatchObject({
      agentId: extLeadId,
      runId,
      kind: 'wake_notice',
      mode: 'notification_only',
    });

    // Idempotent repeat kickoff -> already_kicked_off, ZERO duplicate notifications!
    const repeatKickoff = await ctx.nativeHosts!.kickoffRunLead(runId);
    expect(repeatKickoff).toMatchObject({ ok: true, state: 'already_kicked_off', turnExecutionClaimed: false });
    expect(receivedNotices).toHaveLength(1);

    // External Lead pulls run-scoped kickoff notice, acknowledges it, and dispatches task via dispatchTask!
    const pulled = orch.mailbox.listMessages({ recipientAgentId: extLeadId, runId, status: 'pending' });
    expect(pulled).toHaveLength(1);
    expect(pulled[0]!.id).toBe(kickoff.mailboxMessageId);
    expect(JSON.parse(pulled[0]!.payloadJson)).toMatchObject({ event: 'run_kickoff', runId });
    orch.mailbox.acknowledge(extLeadId, [pulled[0]!.id]);

    const dispatched = await orch.dispatchTask({
      runId,
      taskId: task.id,
      toolName: 'dispatch_task',
      trustedRepoAliases: ['proj_alpha', 'alpha', repoDir],
    });
    const workerTurn = await waitFor(() => standIn.calls.find((c) => c.spec.osId === dispatched.managedSessionId));
    workerTurn.reply('External-dispatched worker completed cleanly.');
    await waitFor(() => (orch.runs.getTask(task.id)?.status === 'completed' ? true : undefined));
    await waitFor(() => (receivedNotices.some((n) => n.kind === 'worker_done' && n.runId === runId) ? true : undefined));

    // Verify orchestrationV2 OFF keeps Swarm Lead tools empty & kickoff refused cleanly!
    const { config: offConfig, root: offRoot } = testConfig();
    tempDirs.push(offRoot);
    const offCtx = createContext(offConfig, { seedReal: false, nativeHostFlags: { orchestrationV2: false } });
    cleanups.push(async () => {
      await offCtx.rooms?.stop();
      await offCtx.orchestration.stop();
      await offCtx.agents.managed?.shutdown();
      await offCtx.nativeHosts?.stop();
      await offCtx.providers.runner.shutdown();
    });
    const offSession = offCtx.agents.managed!.create({
      idempotencyKey: 'off-session-1',
      provider: 'codex',
      title: 'Off Session',
      config: { model: 'standin-model-1', role: 'coordinate', policy: 'review', access: 'restricted', network: 'off', trustRuntime: true },
    });
    expect(offCtx.nativeHosts!.swarmLeadTools(offSession)).toEqual([]);
    const offKickoff = await offCtx.nativeHosts!.kickoffRunLead(runId);
    expect(offKickoff).toMatchObject({ ok: false, state: 'refused', code: 'CONFLICT' });
  }, 60_000);

  it('P1-1 / P1-2 / P2-1 RED->GREEN: refuses worker-only allowedTools at kickoff, enforces live native Lead CWD/symlink revalidation at kickoff & Lead tool calls, and recovers cleanly after transient pre-submit onlyIf Pause cancellation', async () => {
    const { ctx, app, root, standIn, actHeaders } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;

    // --- P1-1: Unchecking orchestration tools refuses kickoffRunLead with AUTHORITY_DENIED (0 turns!) ---
    const createdP1 = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'P1-1 Worker-Only Tools Refusal Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'p1-lead', provider: 'codex' },
      },
      actHeaders,
    );
    expect(createdP1.status, JSON.stringify(createdP1.json)).toBe(200);
    const runP1Id = createdP1.json.run.id as string;
    const grantP1 = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runP1Id}/grant`,
      {
        allowedTools: ['read_file', 'edit_worktree', 'run_targeted_tests', 'create_review_note'],
        allowedRepos: ['alpha'],
        expiresAt: futureGrantExpiry(45),
        allowScopedWorkers: true,
      },
      actHeaders,
    );
    expect(grantP1.status).toBe(200);
    const startP1 = await call(app, 'PATCH', `/api/native-hosts/swarm/runs/${runP1Id}`, { status: 'running' }, actHeaders);
    expect(startP1.status).toBe(200);
    expect(startP1.json.kickoff).toMatchObject({
      ok: false,
      state: 'refused',
      code: 'AUTHORITY_DENIED',
      turnExecutionClaimed: false,
    });
    expect(standIn.calls).toHaveLength(0);

    // --- P1-2: Live native Lead CWD drift & symlink escape fail closed on kickoff AND mid-turn Lead tool calls ---
    const unauthorizedDir = path.join(root, 'repo-forbidden');
    initDisposableGitRepo(unauthorizedDir);
    ctx.store.state.projects.push({
      id: 'forbidden',
      name: 'Forbidden Repo',
      rootPath: unauthorizedDir,
      archived: false,
    } as never);

    // Subcase A: Pre-kickoff CWD drift to unauthorized repo / symlink escape refuses kickoff with AUTHORITY_DENIED (0 turns!)
    const createdDrift = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'P1-2 Pre-Kickoff Drift Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'drift-lead', provider: 'codex' },
      },
      actHeaders,
    );
    const runDriftId = createdDrift.json.run.id as string;
    const driftLeadId = createdDrift.json.leadAgentId as string;
    const driftLeadBinding = orch.getRunAgentBinding(runDriftId, driftLeadId)!;
    const driftLeadSession = ctx.agents.managed!.get(driftLeadBinding.managedSessionId);
    orch.authorizeRunGrant(runDriftId, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'create_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['alpha'],
      expiresAt: futureGrantExpiry(45),
      allowScopedWorkers: true,
    });

    // Mutate live Lead session CWD to a symlink/junction pointing into unauthorizedDir!
    const symlinkEscapePath = path.join(root, 'escape-link');
    fs.symlinkSync(unauthorizedDir, symlinkEscapePath, 'junction');
    const originalDriftCwd = driftLeadSession.cwd;
    (driftLeadSession as { cwd?: string }).cwd = symlinkEscapePath;

    const startDrift = await call(app, 'PATCH', `/api/native-hosts/swarm/runs/${runDriftId}`, { status: 'running' }, actHeaders);
    expect(startDrift.status).toBe(200);
    expect(startDrift.json.kickoff).toMatchObject({
      ok: false,
      state: 'refused',
      code: 'AUTHORITY_DENIED',
      turnExecutionClaimed: false,
    });
    expect(standIn.calls).toHaveLength(0);

    // Restore valid CWD -> kickoff succeeds cleanly!
    (driftLeadSession as { cwd?: string }).cwd = originalDriftCwd;
    const recoveredKickoff = await ctx.nativeHosts!.kickoffRunLead(runDriftId);
    expect(recoveredKickoff).toMatchObject({ ok: true, state: 'committed', turnExecutionClaimed: true });
    const driftTurn = await waitFor(() => standIn.calls.find((c) => c.spec.osId === driftLeadSession.id));
    const driftTools = driftTurn.spec.hostTools!;

    // Subcase B: Mid-turn CWD drift to unauthorizedDir refuses ALL Lead tools fail-closed with AUTHORITY_DENIED!
    (driftLeadSession as { cwd?: string }).cwd = unauthorizedDir;
    const driftedStatus = JSON.parse((await driftTools.call('swarm_run_status', {}, { callId: 'p12-s1' })).text);
    expect(driftedStatus).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    const driftedCreate = JSON.parse((await driftTools.call('swarm_create_task', { title: 'Blocked Drift Task' }, { callId: 'p12-t1' })).text);
    expect(driftedCreate).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    expect(orch.runs.listTasks(runDriftId)).toEqual([]);
    (driftLeadSession as { cwd?: string }).cwd = originalDriftCwd;
    driftTurn.reply('Done after drift check.');

    // --- P2-1: Transient pre-submit onlyIf Pause cancellation does NOT permanently lock out kickoff retry ---
    const createdRetry = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'P2-1 Pre-Submit OnlyIf Pause Retry Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'retry-lead', provider: 'codex' },
      },
      actHeaders,
    );
    const runRetryId = createdRetry.json.run.id as string;
    const retryLeadId = createdRetry.json.leadAgentId as string;
    const retryLeadBinding = orch.getRunAgentBinding(runRetryId, retryLeadId)!;
    const retryLeadSession = ctx.agents.managed!.get(retryLeadBinding.managedSessionId);
    orch.authorizeRunGrant(runRetryId, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'create_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['alpha'],
      expiresAt: futureGrantExpiry(45),
      allowScopedWorkers: true,
    });
    orch.startRun(runRetryId);

    // Simulate a race: PauseControl flips to 'hold' AFTER top-level check, right before managed.send runs onlyIf!
    const origSend = ctx.agents.managed!.send.bind(ctx.agents.managed!);
    const sendSpy = vi.spyOn(ctx.agents.managed!, 'send').mockImplementationOnce(async (id, input, opts) => {
      await ctx.pause.setLevel('hold', 'owner');
      return origSend(id, input, opts);
    });

    const firstAttempt = await ctx.nativeHosts!.kickoffRunLead(runRetryId);
    sendSpy.mockRestore();
    expect(firstAttempt).toMatchObject({
      ok: false,
      state: 'refused',
      code: 'PAUSED',
      turnExecutionClaimed: false,
    });
    expect(standIn.calls.filter((c) => c.spec.osId === retryLeadSession.id)).toHaveLength(0);
    expect(ctx.nativeHosts!.getKickoffRecord(runRetryId)).toMatchObject({
      state: 'failed',
      preSubmitRefusal: true,
    });

    // Unpause -> retry kickoff succeeds cleanly with kickoffTurnCount === 1 (zero permanent lock-out)!
    await ctx.pause.setLevel('off', 'owner');
    const secondAttempt = await ctx.nativeHosts!.kickoffRunLead(runRetryId);
    expect(secondAttempt).toMatchObject({
      ok: true,
      state: 'committed',
      turnExecutionClaimed: true,
    });
    const retryTurn = await waitFor(() => standIn.calls.find((c) => c.spec.osId === retryLeadSession.id));
    expect(standIn.calls.filter((c) => c.spec.osId === retryLeadSession.id)).toHaveLength(1);

    // Subsequent call after committed retry still deduplicates as already_kicked_off (0 duplicates)!
    const thirdAttempt = await ctx.nativeHosts!.kickoffRunLead(runRetryId);
    expect(thirdAttempt).toMatchObject({
      ok: true,
      state: 'already_kicked_off',
      turnExecutionClaimed: false,
    });
    expect(standIn.calls.filter((c) => c.spec.osId === retryLeadSession.id)).toHaveLength(1);
    retryTurn.reply('Retry kickoff succeeded cleanly.');
  }, 60_000);

  it('R3-1 RED->GREEN: re-evaluates live clock at provision boundary, managed.send onlyIf boundary, kickoff onlyIf, and supports renewal/revoke/narrowing on mounted real app Lead HostTool boundary', async () => {
    let clockMs = Date.now();
    const { ctx, app, standIn, actHeaders } = await bootRealProductionApp({
      now: () => new Date(clockMs),
    });
    const orch = ctx.nativeHosts!.orchestrationV2!;

    // Create Draft run with fresh scoped Lead on real mounted app.
    const created = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'R3-1 Live Clock Re-Evaluation Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'r31-lead', provider: 'codex' },
      },
      actHeaders,
    );
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    const runId = created.json.run.id as string;
    const leadAgentId = created.json.leadAgentId as string;
    const leadBinding = orch.getRunAgentBinding(runId, leadAgentId)!;
    const leadSession = ctx.agents.managed!.get(leadBinding.managedSessionId);

    const grantExpiresAtMs = clockMs + 60_000;
    const grantRes = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/grant`,
      {
        allowedTools: ['dispatch_task', 'create_task', 'provision_worker', 'check_updates', 'ack_updates'],
        allowedRepos: ['alpha'],
        maxAgents: 6,
        maxDispatches: 6,
        expiresAt: new Date(grantExpiresAtMs).toISOString(),
        allowScopedWorkers: true,
        autoWakeCoordinator: true,
      },
      actHeaders,
    );
    expect(grantRes.status, JSON.stringify(grantRes.json)).toBe(200);

    // Start run + kick off Lead so we drive real production Lead HostTools!
    const started = await call(app, 'PATCH', `/api/native-hosts/swarm/runs/${runId}`, { status: 'running' }, actHeaders);
    expect(started.status).toBe(200);
    expect(started.json.kickoff).toMatchObject({ ok: true, state: 'committed', turnExecutionClaimed: true });
    const leadTurn = await waitFor(() => standIn.calls.find((c) => c.spec.osId === leadSession.id));
    const tools = leadTurn.spec.hostTools!;

    // Create 3 tasks through the Lead HostTool boundary while grant is valid.
    const t1 = JSON.parse((await tools.call('swarm_create_task', { title: 'Provision Boundary Task' }, { callId: 'r31-t1' })).text);
    const t2 = JSON.parse((await tools.call('swarm_create_task', { title: 'OnlyIf Boundary Task' }, { callId: 'r31-t2' })).text);
    const t3 = JSON.parse((await tools.call('swarm_create_task', { title: 'Renew/Revoke/Narrow Task' }, { callId: 'r31-t3' })).text);
    expect(t1.ok && t2.ok && t3.ok).toBe(true);

    // --- Case 1 (Provision boundary): grant valid on swarm_dispatch_task entry -> block async worker provisioning -> advance clockMs beyond expiresAt -> release ---
    const origEnsure = ctx.worktrees!.ensure.bind(ctx.worktrees!);
    let enteredProvision!: () => void;
    const provisionEntered = new Promise<void>((resolve) => { enteredProvision = resolve; });
    let releaseProvision!: () => void;
    const provisionGate = new Promise<void>((resolve) => { releaseProvision = resolve; });

    const ensureSpy = vi.spyOn(ctx.worktrees!, 'ensure').mockImplementationOnce(async (req) => {
      enteredProvision();
      await provisionGate;
      return origEnsure(req);
    });

    const sessionsBeforeCase1 = ctx.agents.managed!.list().length;
    const bindingsBeforeCase1 = orch.listRunAgents(runId).length;
    const callsBeforeCase1 = standIn.calls.length;

    const pCase1 = tools.call('swarm_dispatch_task', { taskId: t1.task.id, label: 'exp-prov-w' }, { callId: 'r31-d1' });
    await provisionEntered;

    // Cross grant expiry while worker provisioning is in-flight!
    clockMs = grantExpiresAtMs + 5_000;
    releaseProvision();

    const resCase1 = JSON.parse((await pCase1).text);
    ensureSpy.mockRestore();
    expect(resCase1).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    expect(resCase1.error).toMatch(/expired/i);
    // Zero new worker provider turns, zero leaked sessions/bindings, zero dispatches!
    expect(standIn.calls.length).toBe(callsBeforeCase1);
    expect(ctx.agents.managed!.list().length).toBe(sessionsBeforeCase1);
    expect(orch.listRunAgents(runId).length).toBe(bindingsBeforeCase1);
    expect(orch.runs.listDispatches({ runId })).toHaveLength(0);

    // --- Explicit owner renewal restores dispatch ---
    const renewedExpiry1 = clockMs + 60_000;
    const renew1 = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/grant`,
      {
        allowedTools: ['dispatch_task', 'create_task', 'provision_worker', 'check_updates', 'ack_updates'],
        allowedRepos: ['alpha'],
        maxAgents: 6,
        maxDispatches: 6,
        expiresAt: new Date(renewedExpiry1).toISOString(),
        allowScopedWorkers: true,
        autoWakeCoordinator: true,
      },
      actHeaders,
    );
    expect(renew1.status, JSON.stringify(renew1.json)).toBe(200);

    // --- Case 2 (managed.send / onlyIf boundary): grant valid on entry & post-provision -> block managed.send before onlyIf -> advance clockMs beyond expiresAt -> release ---
    const origSend = ctx.agents.managed!.send.bind(ctx.agents.managed!);
    let enteredWorkerSend!: () => void;
    const workerSendEntered = new Promise<void>((resolve) => { enteredWorkerSend = resolve; });
    let releaseWorkerSend!: () => void;
    const workerSendGate = new Promise<void>((resolve) => { releaseWorkerSend = resolve; });

    const sendSpy = vi.spyOn(ctx.agents.managed!, 'send').mockImplementationOnce(async (id, input, opts) => {
      enteredWorkerSend();
      await workerSendGate;
      return origSend(id, input, opts);
    });

    const sessionsBeforeCase2 = ctx.agents.managed!.list().length;
    const bindingsBeforeCase2 = orch.listRunAgents(runId).length;
    const callsBeforeCase2 = standIn.calls.length;

    const pCase2 = tools.call('swarm_dispatch_task', { taskId: t2.task.id, label: 'exp-onlyif-w' }, { callId: 'r31-d2' });
    await workerSendEntered;

    // Cross grant expiry AFTER provisioning succeeded, while blocked before managed.send onlyIf!
    clockMs = renewedExpiry1 + 5_000;
    releaseWorkerSend();

    const resCase2 = JSON.parse((await pCase2).text);
    sendSpy.mockRestore();
    expect(resCase2).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    expect(resCase2.error).toMatch(/expired/i);
    // Zero worker provider turns started, newly provisioned unused worker rolled back cleanly, dispatch settled!
    expect(standIn.calls.length).toBe(callsBeforeCase2);
    expect(ctx.agents.managed!.list().length).toBe(sessionsBeforeCase2);
    expect(orch.listRunAgents(runId).length).toBe(bindingsBeforeCase2);
    const case2Dispatches = orch.runs.listDispatches({ runId });
    expect(case2Dispatches).toHaveLength(1);
    expect(case2Dispatches[0]).toMatchObject({
      executionState: 'execution_ended',
      resourceState: 'resources_released',
    });

    // --- Case 3: Renew -> mid-admission narrowing denies -> renew -> mid-admission revoke denies -> renew -> dispatch succeeds -> Stop still works after expiry! ---
    const renewedExpiry2 = clockMs + 60_000;
    await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/grant`,
      {
        allowedTools: ['dispatch_task', 'create_task', 'provision_worker', 'check_updates', 'ack_updates'],
        allowedRepos: ['alpha'],
        maxAgents: 6,
        maxDispatches: 6,
        expiresAt: new Date(renewedExpiry2).toISOString(),
        allowScopedWorkers: true,
        autoWakeCoordinator: true,
      },
      actHeaders,
    );

    // Mid-admission narrowing during managed.send before onlyIf -> AUTHORITY_DENIED!
    let enteredNarrow!: () => void;
    const narrowEntered = new Promise<void>((resolve) => { enteredNarrow = resolve; });
    let releaseNarrow!: () => void;
    const narrowGate = new Promise<void>((resolve) => { releaseNarrow = resolve; });
    const narrowSpy = vi.spyOn(ctx.agents.managed!, 'send').mockImplementationOnce(async (id, input, opts) => {
      enteredNarrow();
      await narrowGate;
      return origSend(id, input, opts);
    });
    const pNarrow = tools.call('swarm_dispatch_task', { taskId: t3.task.id, label: 'narrow-w' }, { callId: 'r31-d3-narrow' });
    await narrowEntered;
    orch.authorizeRunGrant(runId, {
      authorizedBy: 'owner',
      allowedTools: ['check_updates'],
      allowedRepos: ['alpha'],
      expiresAt: new Date(renewedExpiry2).toISOString(),
    });
    releaseNarrow();
    const resNarrow = JSON.parse((await pNarrow).text);
    narrowSpy.mockRestore();
    expect(resNarrow).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    expect(standIn.calls.length).toBe(callsBeforeCase2);

    // Restore grant, then mid-admission revoke during managed.send before onlyIf -> AUTHORITY_DENIED!
    orch.authorizeRunGrant(runId, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'create_task', 'provision_worker', 'check_updates', 'ack_updates'],
      allowedRepos: ['alpha'],
      maxAgents: 6,
      maxDispatches: 6,
      expiresAt: new Date(renewedExpiry2).toISOString(),
      allowScopedWorkers: true,
    });
    let enteredRevoke!: () => void;
    const revokeEntered = new Promise<void>((resolve) => { enteredRevoke = resolve; });
    let releaseRevoke!: () => void;
    const revokeGate = new Promise<void>((resolve) => { releaseRevoke = resolve; });
    const revokeSpy = vi.spyOn(ctx.agents.managed!, 'send').mockImplementationOnce(async (id, input, opts) => {
      enteredRevoke();
      await revokeGate;
      return origSend(id, input, opts);
    });
    const pRevoke = tools.call('swarm_dispatch_task', { taskId: t3.task.id, label: 'revoke-w' }, { callId: 'r31-d3-revoke' });
    await revokeEntered;
    orch.revokeRunGrant(runId);
    releaseRevoke();
    const resRevoke = JSON.parse((await pRevoke).text);
    revokeSpy.mockRestore();
    expect(resRevoke).toMatchObject({ ok: false, code: 'AUTHORITY_DENIED' });
    expect(standIn.calls.length).toBe(callsBeforeCase2);

    // Explicit owner renewal restores dispatch cleanly!
    const renewedExpiry3 = clockMs + 60_000;
    const renew3 = await call(
      app,
      'POST',
      `/api/native-hosts/swarm/runs/${runId}/grant`,
      {
        allowedTools: ['dispatch_task', 'create_task', 'provision_worker', 'check_updates', 'ack_updates'],
        allowedRepos: ['alpha'],
        maxAgents: 6,
        maxDispatches: 6,
        expiresAt: new Date(renewedExpiry3).toISOString(),
        allowScopedWorkers: true,
      },
      actHeaders,
    );
    expect(renew3.status).toBe(200);
    const resRenewed = JSON.parse((await tools.call('swarm_dispatch_task', { taskId: t3.task.id, label: 'renewed-w' }, { callId: 'r31-d3-ok' })).text);
    expect(resRenewed.ok, JSON.stringify(resRenewed)).toBe(true);
    const workerTurn = await waitFor(() => standIn.calls.find((c) => c.spec.osId === resRenewed.managedSessionId));
    workerTurn.reply('Renewed worker succeeded.');
    leadTurn.reply('Lead finished initial turn.');
    await waitFor(() => (orch.runs.getTask(t3.task.id)?.status === 'completed' ? true : undefined));
    await orch.flushSettlements();

    // Expire grant again -> Stop MUST still work cleanly!
    clockMs = renewedExpiry3 + 10_000;
    const stoppedAfterExpiry = await call(app, 'POST', `/api/native-hosts/swarm/runs/${runId}/stop`, { reason: 'Stop after expiry' }, actHeaders);
    expect(stoppedAfterExpiry.status, JSON.stringify(stoppedAfterExpiry.json)).toBe(200);
    expect(stoppedAfterExpiry.json.result.stopState).toBe('stopped');
    expect(orch.dispatcher.hasActiveOrUncertainCustody(runId)).toBe(false);

    // Also prove kickoffRunLead managed.send onlyIf re-evaluates live clock!
    const createdKick = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'R3-1 Kickoff OnlyIf Expiry Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'r31-kick-lead', provider: 'codex' },
      },
      actHeaders,
    );
    const runKickId = createdKick.json.run.id as string;
    const kickExpiry = clockMs + 30_000;
    orch.authorizeRunGrant(runKickId, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'create_task', 'check_updates'],
      allowedRepos: ['alpha'],
      expiresAt: new Date(kickExpiry).toISOString(),
    });
    orch.startRun(runKickId);

    let enteredKickSend!: () => void;
    const kickSendEntered = new Promise<void>((resolve) => { enteredKickSend = resolve; });
    let releaseKickSend!: () => void;
    const kickSendGate = new Promise<void>((resolve) => { releaseKickSend = resolve; });
    const kickSpy = vi.spyOn(ctx.agents.managed!, 'send').mockImplementationOnce(async (id, input, opts) => {
      enteredKickSend();
      await kickSendGate;
      return origSend(id, input, opts);
    });
    const callsBeforeKick = standIn.calls.length;
    const pKick = ctx.nativeHosts!.kickoffRunLead(runKickId);
    await kickSendEntered;
    clockMs = kickExpiry + 5_000;
    releaseKickSend();
    const kickRes = await pKick;
    kickSpy.mockRestore();
    expect(kickRes).toMatchObject({ ok: false, state: 'refused', code: 'AUTHORITY_DENIED', turnExecutionClaimed: false });
    expect(standIn.calls.length).toBe(callsBeforeKick);
    expect(orch.dispatcher.hasActiveOrUncertainCustody(runKickId)).toBe(false);
  }, 120_000);

  it('R3-2 RED->GREEN: joins kickoff custody into Stop/Complete/team-fence across blocked send, uncertain restart, committed in-flight restart, and enforces strict Lead action-hint run binding', async () => {
    const { ctx, app, standIn, actHeaders } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;
    const guard = (ctx.nativeHosts as unknown as { liveOrchDeps: { engineGuard: TeamEngineExclusionGuard } }).liveOrchDeps.engineGuard;
    expect(guard).toBeDefined();

    // --- Part 1: Blocked managed.send during kickoff BEFORE return/action registration -> concurrent Stop returns stop_unconfirmed, retains team fence, Complete returns 409 ACTIVE_CUSTODY_PRESENT; after release, retry Stop confirms stopped & releases fence ---
    const teamId1 = 'team_r32_blocked_kickoff';
    const created1 = await call(
      app,
      'POST',
      '/api/native-hosts/swarm/runs',
      {
        title: 'R3-2 Blocked Kickoff Custody Run',
        projectId: 'alpha',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'r32-lead-1', provider: 'codex' },
      },
      actHeaders,
    );
    expect(created1.status, JSON.stringify(created1.json)).toBe(200);
    const run1Id = created1.json.run.id as string;
    orch.bindRunToTeam(run1Id, teamId1);
    orch.authorizeRunGrant(run1Id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'create_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['alpha'],
      expiresAt: futureGrantExpiry(45),
    });
    orch.startRun(run1Id);

    const origSend = ctx.agents.managed!.send.bind(ctx.agents.managed!);
    let enteredBlockedKickoff!: () => void;
    const blockedKickoffEntered = new Promise<void>((resolve) => { enteredBlockedKickoff = resolve; });
    let releaseBlockedKickoff!: () => void;
    const blockedKickoffGate = new Promise<void>((resolve) => { releaseBlockedKickoff = resolve; });

    const blockSpy = vi.spyOn(ctx.agents.managed!, 'send').mockImplementationOnce(async (id, input, opts) => {
      enteredBlockedKickoff();
      await blockedKickoffGate;
      return origSend(id, input, opts);
    });

    const kickoffPromise = ctx.nativeHosts!.kickoffRunLead(run1Id);
    await blockedKickoffEntered;

    // While kickoff managed.send is blocked BEFORE return/action registration:
    expect(orch.dispatcher.hasActiveOrUncertainCustody(run1Id)).toBe(true);
    // Complete MUST fail with 409 ACTIVE_CUSTODY_PRESENT!
    const completeWhileBlocked = await call(app, 'PATCH', `/api/native-hosts/swarm/runs/${run1Id}`, { status: 'completed' }, actHeaders);
    expect(completeWhileBlocked.status).toBe(409);
    expect(String(completeWhileBlocked.json.error ?? '')).toMatch(/ACTIVE_CUSTODY_PRESENT/);

    // Concurrent Stop MUST return stop_unconfirmed and RETAIN persisted team fence (blocking conflicting legacy Team Run start)!
    const stopWhileBlocked = await call(app, 'POST', `/api/native-hosts/swarm/runs/${run1Id}/stop`, { reason: 'Stop during blocked kickoff' }, actHeaders);
    expect(stopWhileBlocked.status).toBe(200);
    expect(stopWhileBlocked.json.result.stopState).toBe('stop_unconfirmed');
    expect(guard.ownerOf(teamId1)).toMatchObject({ engine: 'v2', runId: run1Id, custodyState: 'stop_unconfirmed' });
    expect(() => guard.assertAvailable(teamId1, 'legacy')).toThrow();

    // Release blocked managed.send -> onlyIf sees isRunStopped(run1Id) -> refuses pre-submit cleanly, zero provider turns!
    releaseBlockedKickoff();
    const blockedKickoffRes = await kickoffPromise;
    blockSpy.mockRestore();
    expect(blockedKickoffRes).toMatchObject({ ok: false, state: 'refused', turnExecutionClaimed: false });
    expect(standIn.calls).toHaveLength(0);
    expect(ctx.nativeHosts!.getKickoffRecord(run1Id)).toMatchObject({ state: 'failed', preSubmitRefusal: true, executionSettled: true });

    // Retry Stop now confirms stopped and releases team fence cleanly!
    const retryStop = await call(app, 'POST', `/api/native-hosts/swarm/runs/${run1Id}/stop`, { reason: 'Retry stop after blocked kickoff released' }, actHeaders);
    expect(retryStop.status).toBe(200);
    expect(retryStop.json.result.stopState).toBe('stopped');
    expect(guard.ownerOf(teamId1)).toBeUndefined();
    expect(() => guard.assertAvailable(teamId1, 'legacy')).not.toThrow();

    // --- Part 2: Restart with uncertain kickoff -> retains custody + team fence + refuses Complete & conflicting legacy start ---
    const { config: cfgUnc, root: rootUnc } = testConfig();
    tempDirs.push(rootUnc);
    const guardU1 = new TeamEngineExclusionGuard();
    const teamUnc = 'team_r32_uncertain_restart';
    const mgrU1 = new NativeHostsManager({
      dataDir: cfgUnc.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      liveOrchestrationDeps: { engineGuard: guardU1 },
    });
    await mgrU1.start();
    const orchU1 = mgrU1.orchestrationV2!;
    const leadSessU: ManagedSessionLike = { id: 'sess-r32-unc', title: 'Uncertain Lead', provider: 'codex', cwd: rootUnc };
    const leadIdU = toPersistentAgentId(leadSessU.id);
    syncManagedAgentsToRegistry({ db: orchU1.db, wakeNegotiator: orchU1.wakeNegotiator, sessions: [leadSessU] });
    const runU = orchU1.runs.createRun({ title: 'Uncertain Restart Run', projectId: 'proj_r32', coordinatorAgentId: leadIdU, initialStatus: 'running' });
    orchU1.bindRunToTeam(runU.id, teamUnc);
    orchU1.authorizeRunGrant(runU.id, { authorizedBy: 'owner', expiresAt: futureGrantExpiry(45) });
    const opU = `kickoff:${runU.id}`;
    orchU1.outbox.enqueue({
      operationId: opU,
      orderingScope: opU,
      kind: 'mailbox_wake',
      requiresConservativeReconciliation: true,
      payloadJson: JSON.stringify({ kind: 'lead_kickoff', runId: runU.id, leadAgentId: leadIdU }),
    });
    orchU1.outbox.claimByOperationId(opU, { leaseOwner: 'boot-1', leaseMs: 60_000, allowBypassReserved: true });
    orchU1.db.transaction((raw) => {
      raw
        .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(
          `orch_v2:kickoff:${runU.id}`,
          JSON.stringify({
            runId: runU.id,
            operationId: opU,
            idempotencyKey: `swarm-v2:kickoff:${runU.id}`,
            leadAgentId: leadIdU,
            managedSessionId: leadSessU.id,
            mode: 'native_managed',
            state: 'submitting',
            executionSettled: false,
            startedAt: new Date().toISOString(),
          }),
        );
    });
    await mgrU1.stop();

    const guardU2 = new TeamEngineExclusionGuard();
    const sendSpyU2 = vi.fn(async () => ({ id: 'never-resend', delivery: 'acknowledged' }));
    const mgrU2 = new NativeHostsManager({
      dataDir: cfgUnc.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      liveOrchestrationDeps: {
        engineGuard: guardU2,
        getManaged: () => ({
          list: () => [leadSessU],
          send: sendSpyU2,
          sendActionId: () => undefined,
          actionOutcome: () => undefined,
        }),
      },
    });
    cleanups.push(() => mgrU2.stop());
    await mgrU2.start();
    const orchU2 = mgrU2.orchestrationV2!;

    expect(sendSpyU2).not.toHaveBeenCalled();
    expect(mgrU2.getKickoffRecord(runU.id)).toMatchObject({ state: 'uncertain', executionSettled: false });
    expect(orchU2.dispatcher.hasActiveOrUncertainCustody(runU.id)).toBe(true);
    expect(orchU2.hasUncertainCustody(runU.id)).toBe(true);
    expect(guardU2.ownerOf(teamUnc)).toMatchObject({ engine: 'v2', runId: runU.id, custodyState: 'stop_unconfirmed' });
    expect(() => guardU2.assertAvailable(teamUnc, 'legacy')).toThrow();
    expect(() => orchU2.transitionRun(runU.id, 'completed')).toThrow(/ACTIVE_CUSTODY_PRESENT/);

    // --- Part 3: Restart with committed in-flight/unconfirmed kickoff action -> rehydrates custody on startup, retains team fence, refuses Complete & legacy start, releases cleanly after settled proof ---
    const { config: cfgCom, root: rootCom } = testConfig();
    tempDirs.push(rootCom);
    const guardC1 = new TeamEngineExclusionGuard();
    const teamCom = 'team_r32_committed_restart';
    const mgrC1 = new NativeHostsManager({
      dataDir: cfgCom.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      liveOrchestrationDeps: { engineGuard: guardC1 },
    });
    await mgrC1.start();
    const orchC1 = mgrC1.orchestrationV2!;
    const leadSessC: ManagedSessionLike = { id: 'sess-r32-com', title: 'Committed Lead', provider: 'codex', cwd: rootCom };
    const leadIdC = toPersistentAgentId(leadSessC.id);
    syncManagedAgentsToRegistry({ db: orchC1.db, wakeNegotiator: orchC1.wakeNegotiator, sessions: [leadSessC] });
    const runC = orchC1.runs.createRun({ title: 'Committed In-Flight Restart Run', projectId: 'proj_r32', coordinatorAgentId: leadIdC, initialStatus: 'running' });
    orchC1.bindRunToTeam(runC.id, teamCom);
    orchC1.authorizeRunGrant(runC.id, { authorizedBy: 'owner', expiresAt: futureGrantExpiry(45) });
    const actComId = 'act_r32_committed_live_1';
    orchC1.db.transaction((raw) => {
      raw
        .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(
          `orch_v2:kickoff:${runC.id}`,
          JSON.stringify({
            runId: runC.id,
            operationId: `kickoff:${runC.id}`,
            idempotencyKey: `swarm-v2:kickoff:${runC.id}`,
            leadAgentId: leadIdC,
            managedSessionId: leadSessC.id,
            mode: 'native_managed',
            state: 'committed',
            sendActionId: actComId,
            executionSettled: false,
            startedAt: new Date().toISOString(),
            committedAt: new Date().toISOString(),
          }),
        );
    });
    await mgrC1.stop();

    let committedActionSettled = false;
    let interruptConfirmed = false;
    const guardC2 = new TeamEngineExclusionGuard();
    const sendSpyC2 = vi.fn(async () => ({ id: 'never-replay', delivery: 'acknowledged' }));
    const mgrC2 = new NativeHostsManager({
      dataDir: cfgCom.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      liveOrchestrationDeps: {
        engineGuard: guardC2,
        getManaged: () => ({
          list: () => [{ ...leadSessC, execution: committedActionSettled ? 'interrupted' : 'running' }],
          send: sendSpyC2,
          sendActionId: (key) => (key === `swarm-v2:kickoff:${runC.id}` ? actComId : undefined),
          interrupt: async () => (interruptConfirmed ? { ok: true } : { confirmed: false }),
          actionOutcome: (id) => (
            id === actComId
              ? committedActionSettled
                ? {
                    action: { id: actComId, sessionId: leadSessC.id, delivery: 'acknowledged', terminalResult: { state: 'interrupted' } },
                    settled: true,
                    uncertain: false,
                  }
                : {
                    action: { id: actComId, sessionId: leadSessC.id, delivery: 'acknowledged' },
                    settled: false,
                    uncertain: false,
                  }
              : undefined
          ),
        }),
      },
    });
    cleanups.push(() => mgrC2.stop());
    await mgrC2.start();
    const orchC2 = mgrC2.orchestrationV2!;

    // Rehydrated into live custody with ZERO blind replay!
    expect(sendSpyC2).not.toHaveBeenCalled();
    expect(orchC2.dispatcher.getRunIdForWakeAction(actComId)).toBe(runC.id);
    expect(orchC2.dispatcher.hasActiveOrUncertainCustody(runC.id)).toBe(true);
    expect(guardC2.ownerOf(teamCom)).toMatchObject({ engine: 'v2', runId: runC.id });
    expect(() => guardC2.assertAvailable(teamCom, 'legacy')).toThrow();
    expect(() => orchC2.transitionRun(runC.id, 'completed')).toThrow(/ACTIVE_CUSTODY_PRESENT/);

    // Stop while interrupt unconfirmed -> stop_unconfirmed & fence retained!
    const stopUnconfC2 = await orchC2.stopRun(runC.id, { reason: 'Unconfirmed interrupt on committed kickoff' });
    expect(stopUnconfC2.stopState).toBe('stop_unconfirmed');
    expect(guardC2.ownerOf(teamCom)).toMatchObject({ engine: 'v2', runId: runC.id, custodyState: 'stop_unconfirmed' });
    expect(() => guardC2.assertAvailable(teamCom, 'legacy')).toThrow();

    // Once actual settled proof arrives -> retry Stop marks executionSettled=true & releases fence cleanly!
    committedActionSettled = true;
    interruptConfirmed = true;
    const stopConfirmedC2 = await orchC2.stopRun(runC.id, { reason: 'Retry stop after settled proof' });
    expect(stopConfirmedC2.stopState).toBe('stopped');
    expect(mgrC2.getKickoffRecord(runC.id)?.executionSettled).toBe(true);
    expect(guardC2.ownerOf(teamCom)).toBeUndefined();
    expect(() => guardC2.assertAvailable(teamCom, 'legacy')).not.toThrow();

    // Also prove committed kickoff whose actionOutcome is unknown/throws on restart escalates to uncertain + holds fence!
    const { config: cfgUnk, root: rootUnk } = testConfig();
    tempDirs.push(rootUnk);
    const guardK1 = new TeamEngineExclusionGuard();
    const teamUnk = 'team_r32_committed_unknown';
    const mgrK1 = new NativeHostsManager({
      dataDir: cfgUnk.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      liveOrchestrationDeps: { engineGuard: guardK1 },
    });
    await mgrK1.start();
    const orchK1 = mgrK1.orchestrationV2!;
    const leadSessK: ManagedSessionLike = { id: 'sess-r32-unk', title: 'Unknown Outcome Lead', provider: 'codex', cwd: rootUnk };
    const leadIdK = toPersistentAgentId(leadSessK.id);
    syncManagedAgentsToRegistry({ db: orchK1.db, wakeNegotiator: orchK1.wakeNegotiator, sessions: [leadSessK] });
    const runK = orchK1.runs.createRun({ title: 'Committed Unknown Outcome Run', projectId: 'proj_r32', coordinatorAgentId: leadIdK, initialStatus: 'running' });
    orchK1.bindRunToTeam(runK.id, teamUnk);
    orchK1.authorizeRunGrant(runK.id, { authorizedBy: 'owner', expiresAt: futureGrantExpiry(45) });
    orchK1.db.transaction((raw) => {
      raw
        .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(
          `orch_v2:kickoff:${runK.id}`,
          JSON.stringify({
            runId: runK.id,
            operationId: `kickoff:${runK.id}`,
            idempotencyKey: `swarm-v2:kickoff:${runK.id}`,
            leadAgentId: leadIdK,
            managedSessionId: leadSessK.id,
            mode: 'native_managed',
            state: 'committed',
            sendActionId: 'act_r32_throws',
            executionSettled: false,
            startedAt: new Date().toISOString(),
            committedAt: new Date().toISOString(),
          }),
        );
    });
    await mgrK1.stop();

    const guardK2 = new TeamEngineExclusionGuard();
    const mgrK2 = new NativeHostsManager({
      dataDir: cfgUnk.dataDir,
      live: false,
      flags: { orchestrationV2: true, shadowDb: true },
      liveOrchestrationDeps: {
        engineGuard: guardK2,
        getManaged: () => ({
          list: () => [leadSessK],
          send: vi.fn(async () => ({ id: 'never', delivery: 'acknowledged' })),
          actionOutcome: () => { throw new Error('managed outcome store unavailable'); },
        }),
      },
    });
    cleanups.push(() => mgrK2.stop());
    await mgrK2.start();
    expect(mgrK2.getKickoffRecord(runK.id)).toMatchObject({ state: 'uncertain', executionSettled: false });
    expect(guardK2.ownerOf(teamUnk)).toMatchObject({ engine: 'v2', runId: runK.id, custodyState: 'stop_unconfirmed' });
    expect(() => guardK2.assertAvailable(teamUnk, 'legacy')).toThrow();
    expect(() => mgrK2.orchestrationV2!.transitionRun(runK.id, 'completed')).toThrow(/ACTIVE_CUSTODY_PRESENT/);

    // --- Part 4: Strict Lead Action-Hint Run Binding ---
    const sharedLeadSession = ctx.agents.managed!.create({
      idempotencyKey: 'r32-shared-lead-session',
      provider: 'codex',
      title: 'Shared Lead',
      projectId: 'alpha',
      config: { model: 'standin-model-1', role: 'coordinate', policy: 'workspace', access: 'restricted', network: 'off', trustRuntime: true },
    });
    const sharedLeadId = toPersistentAgentId(sharedLeadSession.id);
    syncManagedAgentsToRegistry({ db: orch.db, wakeNegotiator: orch.wakeNegotiator, sessions: [sharedLeadSession] });

    const runA = orch.runs.createRun({ title: 'Run A (Old)', projectId: 'proj_alpha', coordinatorAgentId: sharedLeadId, initialStatus: 'running' });
    const runB = orch.runs.createRun({ title: 'Run B (New)', projectId: 'proj_alpha', coordinatorAgentId: sharedLeadId, initialStatus: 'running' });
    orch.authorizeRunGrant(runA.id, { authorizedBy: 'owner', allowedTools: ['swarm_run_status', 'dispatch_task'], expiresAt: futureGrantExpiry(45) });
    orch.authorizeRunGrant(runB.id, { authorizedBy: 'owner', allowedTools: ['swarm_run_status', 'dispatch_task'], expiresAt: futureGrantExpiry(45) });

    // Record a persisted kickoff actionId and mailbox message belonging to Run A.
    const runAKickoffActionId = 'act_r32_runA_kickoff';
    orch.db.transaction((raw) => {
      raw
        .prepare("INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(
          `orch_v2:kickoff:${runA.id}`,
          JSON.stringify({
            runId: runA.id,
            operationId: `kickoff:${runA.id}`,
            idempotencyKey: `swarm-v2:kickoff:${runA.id}`,
            leadAgentId: sharedLeadId,
            managedSessionId: sharedLeadSession.id,
            mode: 'native_managed',
            state: 'committed',
            sendActionId: runAKickoffActionId,
            executionSettled: true,
            startedAt: new Date().toISOString(),
            committedAt: new Date().toISOString(),
          }),
        );
    });
    const { message: runAMail } = orch.mailbox.send({
      recipientAgentId: sharedLeadId,
      senderKind: 'worker',
      senderId: 'agent_worker_a',
      runId: runA.id,
      kind: 'worker_done',
      payload: { summary: 'Run A update' },
    });

    const mkAction = (partial: { id: string; key: string; scope?: { runId?: string } }) => ({
      id: partial.id,
      key: partial.key,
      digest: 'd',
      sessionId: sharedLeadSession.id,
      kind: 'send' as const,
      delivery: 'acknowledged' as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...(partial.scope ? { scope: partial.scope } : {}),
    });

    // Subcase 4a: BOTH Run A & Run B active -> unhinted action returns [] (NEVER guesses newest!), while explicit hints bind exact run!
    expect(ctx.nativeHosts!.swarmLeadTools(sharedLeadSession)).toEqual([]);
    expect(ctx.nativeHosts!.swarmLeadTools(sharedLeadSession, mkAction({ id: 'act_unhinted', key: 'user:manual-1' }))).toEqual([]);
    const toolsA = ctx.nativeHosts!.swarmLeadTools(sharedLeadSession, mkAction({ id: 'act_k_a', key: `swarm-v2:kickoff:${runA.id}` }));
    expect(toolsA).toHaveLength(5);
    const toolsB = ctx.nativeHosts!.swarmLeadTools(sharedLeadSession, mkAction({ id: 'act_k_b', key: `swarm-v2:kickoff:${runB.id}` }));
    expect(toolsB).toHaveLength(5);

    // Subcase 4b: Stop Run A so Run B is the ONLY active run -> delayed kickoff/mail/actionId/scope action from Run A MUST return [] (ZERO Run B tools!)
    await orch.stopRun(runA.id, { reason: 'Stop Run A' });
    expect(ctx.nativeHosts!.swarmLeadTools(sharedLeadSession, mkAction({ id: 'act_delayed_k_a', key: `swarm-v2:kickoff:${runA.id}` }))).toEqual([]);
    expect(ctx.nativeHosts!.swarmLeadTools(sharedLeadSession, mkAction({ id: 'act_delayed_m_a', key: `swarm-mail:${runAMail.id}` }))).toEqual([]);
    expect(ctx.nativeHosts!.swarmLeadTools(sharedLeadSession, mkAction({ id: runAKickoffActionId, key: 'unrelated:key' }))).toEqual([]);
    expect(ctx.nativeHosts!.swarmLeadTools(sharedLeadSession, mkAction({ id: 'act_scope_a', key: 'unrelated:scope', scope: { runId: runA.id } }))).toEqual([]);

    // Meanwhile, valid Run B action (or unhinted when Run B is sole active run) returns Run B's 5 tools!
    const validRunBTools = ctx.nativeHosts!.swarmLeadTools(sharedLeadSession, mkAction({ id: 'act_valid_b', key: `swarm-v2:kickoff:${runB.id}` }));
    expect(validRunBTools).toHaveLength(5);
    const statusResB = JSON.parse(await validRunBTools.find((t) => t.name === 'swarm_run_status')!.run({}, { callId: 'check-b' }));
    expect(statusResB).toMatchObject({ ok: true, run: { id: runB.id } });
  }, 120_000);

  it('R4-1 RED/GREEN: worker action in Run A NEVER inherits Lead tools from unrelated active Run B, while Run B kickoff and completion-wake still receive Run B Lead tools', async () => {
    const { ctx, repoDir, standIn } = await bootRealProductionApp();
    const orch = ctx.nativeHosts!.orchestrationV2!;
    const canonicalRepoDir = fs.realpathSync.native(repoDir);

    const dualSession = ctx.agents.managed!.create({
      idempotencyKey: 'r41-dual-worker-a-lead-b',
      provider: 'codex',
      title: 'Dual Worker-A / Lead-B Session',
      projectId: 'alpha',
      config: { model: 'standin-model-1', role: 'coordinate', policy: 'workspace', access: 'restricted', network: 'off', trustRuntime: true },
    });
    const dualAgentId = toPersistentAgentId(dualSession.id);
    syncManagedAgentsToRegistry({ db: orch.db, wakeNegotiator: orch.wakeNegotiator, sessions: [dualSession] });

    // Run A: active run on alpha with dualSession explicitly attached as a WORKER (NOT Lead).
    const runA = orch.runs.createRun({
      title: 'R4-1 Run A (Worker Run)',
      projectId: 'proj_alpha',
      initialStatus: 'running',
    });
    orch.authorizeRunGrant(runA.id, {
      authorizedBy: 'owner',
      allowedAgentIds: [dualAgentId],
      attachAgentIds: [dualAgentId],
      attachWorktreePaths: { [dualAgentId]: canonicalRepoDir },
      allowScopedWorkers: false,
      allowedTools: ['dispatch_task'],
      allowedRepos: ['alpha', canonicalRepoDir],
      maxDispatches: 5,
      maxAgents: 2,
      maxParallel: 2,
      expiresAt: futureGrantExpiry(45),
    });
    const taskA = orch.runs.createTask({
      runId: runA.id,
      projectId: 'proj_alpha',
      title: 'Worker task in Run A',
      description: 'Execute scoped worker work in Run A without any Run B Lead tools.',
      assignedAgentId: dualAgentId,
    });

    // Run B: active run on the SAME registered project alpha with dualSession assigned as existing LEAD.
    const runB = orch.runs.createRun({
      title: 'R4-1 Run B (Lead Run)',
      projectId: 'proj_alpha',
      coordinatorAgentId: dualAgentId,
      initialStatus: 'running',
    });
    orch.authorizeRunGrant(runB.id, {
      authorizedBy: 'owner',
      allowedTools: ['swarm_run_status', 'create_task', 'dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['alpha', canonicalRepoDir],
      maxDispatches: 5,
      maxAgents: 2,
      maxParallel: 2,
      expiresAt: futureGrantExpiry(45),
    });

    const SWARM_LEAD_TOOLS = [
      'swarm_run_status',
      'swarm_create_task',
      'swarm_dispatch_task',
      'swarm_check_updates',
      'swarm_ack_updates',
    ];

    // 1. Production dispatchTask sends worker turn for Run A (key = swarm-dispatch:<dispatchId>) -> MUST receive 0 Swarm Lead tools!
    const dispatched = await orch.dispatchTask({
      runId: runA.id,
      taskId: taskA.id,
      agentId: dualAgentId,
      prompt: 'Run A worker turn must never see Run B Lead tools.',
      trustedRepoAliases: ['alpha', canonicalRepoDir],
    });
    expect(dispatched.actionId).toBeTruthy();

    await waitFor(
      () => standIn.calls.some((c) => c.spec.osId === dualSession.id && c.spec.actionId === dispatched.actionId),
      15_000,
    );
    const workerTurnA = standIn.calls.find((c) => c.spec.osId === dualSession.id && c.spec.actionId === dispatched.actionId)!;
    const workerTurnTools = workerTurnA.spec.hostTools?.specs.map((s) => s.name) ?? [];
    for (const leadTool of SWARM_LEAD_TOOLS) {
      expect(workerTurnTools).not.toContain(leadTool);
    }

    // Verify persisted ManagedAction carries trusted Run A attribution and swarm-dispatch key, AND swarmLeadTools returns [].
    const snapAfterDispatch = ctx.agents.managed!.snapshot(dualSession.id);
    const persistedWorkerAction = snapAfterDispatch.actions.find((a) => a.id === dispatched.actionId)!;
    expect(persistedWorkerAction).toBeDefined();
    expect(persistedWorkerAction.key).toBe(`swarm-dispatch:${dispatched.dispatch.id}`);
    expect(persistedWorkerAction.scope).toMatchObject({ runId: runA.id, taskId: taskA.id });
    expect(ctx.nativeHosts!.swarmLeadTools(dualSession, persistedWorkerAction)).toEqual([]);
    expect(orch.dispatcher.isWorkerDispatchAction(dispatched.actionId!)).toBe(true);

    // Even if key is stripped and scope.runId points at Run B, isWorkerDispatchAction(actionId) STILL blocks Lead tools!
    const mkAction = (partial: { id: string; key: string; scope?: { runId?: string; taskId?: string } }) => ({
      id: partial.id,
      key: partial.key,
      digest: 'd',
      sessionId: dualSession.id,
      kind: 'send' as const,
      delivery: 'acknowledged' as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...(partial.scope ? { scope: partial.scope } : {}),
    });
    expect(
      ctx.nativeHosts!.swarmLeadTools(
        dualSession,
        mkAction({ id: dispatched.actionId!, key: 'unrelated:key', scope: { runId: runB.id } }),
      ),
    ).toEqual([]);

    // Settle worker turn and verify persisted dispatch-action attribution remains non-Lead even after activeDispatches clears.
    workerTurnA.reply('Run A worker finished cleanly.');
    await waitFor(() => orch.runs.getDispatch(dispatched.dispatch.id)?.resultState === 'succeeded', 15_000);
    expect(orch.dispatcher.isWorkerDispatchAction(dispatched.actionId!)).toBe(true);
    expect(
      ctx.nativeHosts!.swarmLeadTools(
        dualSession,
        mkAction({ id: dispatched.actionId!, key: 'unrelated:key', scope: { runId: runB.id } }),
      ),
    ).toEqual([]);

    // 2. Unknown / stopped / stale swarm-dispatch key ALSO receives [] (even if scope.runId names Run B!).
    expect(
      ctx.nativeHosts!.swarmLeadTools(dualSession, mkAction({ id: 'act_unknown_dsp', key: 'swarm-dispatch:dsp_unknown_stale' })),
    ).toEqual([]);
    expect(
      ctx.nativeHosts!.swarmLeadTools(
        dualSession,
        mkAction({ id: 'act_unknown_dsp_scoped', key: 'swarm-dispatch:dsp_unknown_stale', scope: { runId: runB.id } }),
      ),
    ).toEqual([]);

    // 3. Run B's valid kickoff and completion-wake turns STILL receive Run B's 5 Swarm Lead tools!
    const kickoffRes = await ctx.nativeHosts!.kickoffRunLead(runB.id);
    expect(kickoffRes.ok).toBe(true);
    expect(kickoffRes.sendActionId).toBeTruthy();
    await waitFor(
      () => standIn.calls.some((c) => c.spec.osId === dualSession.id && c.spec.actionId === kickoffRes.sendActionId),
      15_000,
    );
    const kickoffTurnB = standIn.calls.find((c) => c.spec.osId === dualSession.id && c.spec.actionId === kickoffRes.sendActionId)!;
    const kickoffToolNames = kickoffTurnB.spec.hostTools?.specs.map((s) => s.name) ?? [];
    for (const leadTool of SWARM_LEAD_TOOLS) {
      expect(kickoffToolNames).toContain(leadTool);
    }
    const kickoffStatusRes = await kickoffTurnB.spec.hostTools!.call('swarm_run_status', {}, { callId: 'r41-kickoff-b' });
    expect(kickoffStatusRes.success).toBe(true);
    const kickoffStatus = JSON.parse(kickoffStatusRes.text);
    expect(kickoffStatus).toMatchObject({ ok: true, run: { id: runB.id } });
    kickoffTurnB.reply('Run B Lead kickoff acknowledged.');
    await waitFor(() => ctx.agents.managed!.actionOutcome(kickoffRes.sendActionId!)?.settled === true, 15_000);

    // Valid completion-wake turn for Run B (swarm-mail:<mailId>) ALSO receives Run B's 5 Swarm Lead tools!
    const { message: runBMail } = orch.mailbox.send({
      recipientAgentId: dualAgentId,
      senderKind: 'worker',
      senderId: 'agent_worker_b',
      runId: runB.id,
      kind: 'worker_done',
      payload: { summary: 'Worker B completed task' },
    });
    const wakeToolsB = ctx.nativeHosts!.swarmLeadTools(
      dualSession,
      mkAction({ id: 'act_r41_wake_b', key: `swarm-mail:${runBMail.id}` }),
    );
    expect(wakeToolsB.map((t) => t.name)).toEqual(SWARM_LEAD_TOOLS);
    const wakeStatusB = JSON.parse(await wakeToolsB.find((t) => t.name === 'swarm_run_status')!.run({}, { callId: 'r41-wake-b' }));
    expect(wakeStatusB).toMatchObject({ ok: true, run: { id: runB.id } });
  }, 60_000);
});
