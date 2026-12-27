import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LatticePersistenceOwner } from '../../db/persistence-owner.js';
import { coded } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { DEFAULT_NATIVE_HOST_FLAGS } from '../../native-hosts/flags.js';
import { RevisionReviewStore } from '../revision-reviews.js';
import {
  createManagedWakeDispatchAdapter,
  toPersistentAgentId,
  type ManagedSessionLike,
  type ManagedWakeTarget,
} from './live-bridges.js';
import { createAppHumanOwnerVerifier } from './owner-verifier.js';
import { registerSwarmRoutes, type SwarmNativeHostsLike, type SwarmStateResponse } from './routes.js';
import { OrchestrationV2Facade } from './service-facade.js';

const APPROVAL_TOKEN = 'r11b-controls-approval-token-9876543210';
const TRUSTED_ORIGIN = 'http://127.0.0.1:4871';

function futureGrantExpiry(offsetMs = 45 * 60_000): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function createDirLink(targetDir: string, linkPath: string): void {
  fs.symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

interface R11bHarness {
  readonly dir: string;
  readonly owner: LatticePersistenceOwner;
  readonly facade: OrchestrationV2Facade;
  readonly sessions: Array<ManagedSessionLike & { execution: string }>;
  readonly app: Hono;
  interruptMode: 'confirm' | 'unconfirmed';
}

const activeOwners: LatticePersistenceOwner[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeOwners.length > 0) {
    await activeOwners.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function approvedHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    origin: TRUSTED_ORIGIN,
    'x-agentic-os-approval': APPROVAL_TOKEN,
  };
}

function makeRequireApproval(): (c: Context) => void {
  return (c: Context) => {
    if (c.req.header('origin') !== TRUSTED_ORIGIN) {
      throw coded('Confirmations are accepted only from the Lattice Aspect page itself.', 'FORBIDDEN');
    }
    if (!sameKey(c.req.header('x-agentic-os-approval'), APPROVAL_TOKEN)) {
      throw coded('This confirmation is from an earlier start of Lattice Aspect.', 'FORBIDDEN');
    }
  };
}

async function createR11bHarness(): Promise<R11bHarness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-r11b-ctrl-'));
  tempDirs.push(dir);
  const owner = await LatticePersistenceOwner.open(dir);
  activeOwners.push(owner);

  const projects = [{ id: 'proj-lattice', name: 'Lattice Aspect' }];
  const sessions: Array<ManagedSessionLike & { execution: string }> = [
    {
      id: 'sess-orion-1',
      title: 'Orion Architect',
      provider: 'claude',
      projectId: 'proj-lattice',
      cwd: 'C:/worktrees/lattice/orion',
      configVersion: 5,
      execution: 'idle',
    },
    {
      id: 'sess-kepler-2',
      title: 'Kepler Reviewer',
      provider: 'codex',
      projectId: 'proj-lattice',
      cwd: 'C:/worktrees/lattice/kepler',
      configVersion: 3,
      execution: 'idle',
    },
    {
      id: 'sess-cursor-retired',
      title: 'Retired Cursor Agent',
      provider: 'cursor',
      projectId: 'proj-lattice',
      cwd: 'C:/worktrees/lattice/cursor',
      configVersion: 1,
      execution: 'idle',
    },
  ];

  let actionSeq = 0;
  let scopedSeq = 0;
  const harnessState = { interruptMode: 'confirm' as 'confirm' | 'unconfirmed' };

  const managedTarget: ManagedWakeTarget = {
    list: () => sessions,
    send: vi.fn(async (sessionId: string) => {
      actionSeq += 1;
      const target = sessions.find((s) => s.id === sessionId);
      if (target) target.execution = 'working';
      return { id: `act_${actionSeq}`, delivery: 'acknowledged' };
    }),
    interrupt: vi.fn(async (sessionId: string) => {
      if (harnessState.interruptMode === 'unconfirmed') {
        return { ok: false, confirmed: false, delivery: 'unknown' };
      }
      const target = sessions.find((s) => s.id === sessionId);
      if (target) target.execution = 'idle';
      return { ok: true, confirmed: true };
    }),
    cancel: vi.fn(),
  };

  const facadeBox: { current?: OrchestrationV2Facade } = {};
  const wakeAdapter = createManagedWakeDispatchAdapter({
    getManaged: () => managedTarget,
    getWakeNegotiator: () => facadeBox.current?.wakeNegotiator,
  });

  const ownerVerifier = createAppHumanOwnerVerifier({
    expectedApprovalToken: () => APPROVAL_TOKEN,
    expectedOwnerId: 'owner',
  });

  const facade = new OrchestrationV2Facade({
    db: owner.db,
    verifyHumanOwner: ownerVerifier,
    wakeAdapter,
    getManaged: () => managedTarget,
    provisionScopedWorker: (req) => {
      scopedSeq += 1;
      const id = `sess-scoped-${scopedSeq}`;
      const worktreePath = req.worktreePath ?? `C:/worktrees/r11b/${req.runId}/scoped-${scopedSeq}`;
      const session: ManagedSessionLike & { execution: string } = {
        id,
        title: req.label ? `Scoped ${req.label}` : `Scoped Worker ${scopedSeq}`,
        provider: req.provider ?? 'codex',
        projectId: req.projectId ?? 'proj-lattice',
        cwd: worktreePath,
        configVersion: 1,
        execution: 'idle',
      };
      sessions.push(session);
      return {
        session,
        worktreePath,
        branch: `swarm/${req.runId}/scoped-${scopedSeq}`,
      };
    },
  });
  facadeBox.current = facade;

  const reviews = new RevisionReviewStore(owner.db, { verifyHumanOwner: ownerVerifier });
  const hosts: SwarmNativeHostsLike = {
    flags: { ...DEFAULT_NATIVE_HOST_FLAGS, shadowDb: true, orchestrationV2: true },
    orchestrationV2: facade,
    revisionReviews: reviews,
    worktreePool: undefined,
    supervisedRuntimeHost: undefined,
  };

  const app = new Hono();
  registerSwarmRoutes(app, {
    getNativeHosts: () => hosts,
    getManaged: () => managedTarget,
    getProjects: () => projects,
    getIssues: () => undefined,
    getPause: () => undefined,
    requireApproval: makeRequireApproval(),
  });

  return {
    dir,
    owner,
    facade,
    sessions,
    app,
    get interruptMode() {
      return harnessState.interruptMode;
    },
    set interruptMode(mode: 'confirm' | 'unconfirmed') {
      harnessState.interruptMode = mode;
    },
  };
}

describe('R11b Option 1 v2 Backend Controls — Origin, Lead Custody, Grant Lifecycle, and Unbounded Workers', () => {
  it('creates manual user-origin Draft swarm without auto-start and distinguishes user vs agent origin in GET /state', async () => {
    const h = await createR11bHarness();

    // Default HTTP POST creates a user-origin Draft (status: pending) and NEVER auto-starts.
    const createUserRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Manual Paper Contrast Audit',
        projectId: 'proj-lattice',
        objective: 'Verify Signal and Paper contrast across the Control Deck.',
        baseBranch: 'nebula/batch-b-candidate1',
      }),
    });
    expect(createUserRes.status).toBe(200);
    const userCreated = await createUserRes.json() as { run: { id: string; status: string }; origin: string };
    expect(userCreated.run.status).toBe('pending');
    expect(userCreated.origin).toBe('user');

    // Explicit agent-origin swarm
    const createAgentRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Agent-Spawned Verification Swarm',
        projectId: 'proj-lattice',
        origin: 'agent',
        createdBy: 'Orion',
        coordinatorAgentId: 'sess-orion-1',
      }),
    });
    expect(createAgentRes.status).toBe(200);
    const agentCreated = await createAgentRes.json() as { run: { id: string; status: string }; origin: string; leadAgentId?: string };
    expect(agentCreated.run.status).toBe('pending');
    expect(agentCreated.origin).toBe('agent');
    expect(agentCreated.leadAgentId).toBe(toPersistentAgentId('sess-orion-1'));

    // Read-only GET /state surfaces origin, leadAgentId, grant, bindings, canReassignLead cleanly.
    const stateRes = await h.app.request('/native-hosts/swarm/state');
    expect(stateRes.status).toBe(200);
    const state = await stateRes.json() as SwarmStateResponse;

    const userRun = state.runs.find((r) => r.id === userCreated.run.id)!;
    expect(userRun.origin).toBe('user');
    expect(userRun.objective).toBe('Verify Signal and Paper contrast across the Control Deck.');
    expect(userRun.baseBranch).toBe('nebula/batch-b-candidate1');
    expect(userRun.leadAgentId).toBeUndefined();
    expect(userRun.grant).toBeUndefined();
    expect(userRun.bindings).toEqual([]);
    expect(userRun.canReassignLead).toBe(true);

    const agentRun = state.runs.find((r) => r.id === agentCreated.run.id)!;
    expect(agentRun.origin).toBe('agent');
    expect(agentRun.createdBy).toBe('Orion');
    expect(agentRun.leadAgentId).toBe(toPersistentAgentId('sess-orion-1'));
    expect(agentRun.leadMode).toBe('existing');
  });

  it('enforces PATCH /runs/:id/lead custody: allows pending/paused/stopped, supports existing & scoped Leads, and refuses 409 when running or under uncertain custody', async () => {
    const h = await createR11bHarness();

    // Create Draft swarm with no Lead yet.
    const createRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ title: 'Lead Custody Verification', projectId: 'proj-lattice' }),
    });
    const { run } = await createRes.json() as { run: { id: string } };

    // Approval header is required (fail-closed 403).
    const unauthRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-orion-1' }),
    });
    expect(unauthRes.status).toBe(403);

    // Retired cursor agent is refused with 403 FORBIDDEN.
    const cursorRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-cursor-retired' }),
    });
    expect(cursorRes.status).toBe(403);

    // 1) Pending (Draft): assign existing managed agent (preserves prior identity & history).
    const assignExistingRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-orion-1' }),
    });
    expect(assignExistingRes.status).toBe(200);
    const assignedExisting = await assignExistingRes.json() as { leadAgentId: string; leadMode: string };
    expect(assignedExisting.leadAgentId).toBe(toPersistentAgentId('sess-orion-1'));
    expect(assignedExisting.leadMode).toBe('existing');
    expect(h.sessions[0]!.title).toBe('Orion Architect');
    expect(h.sessions[0]!.configVersion).toBe(5);

    // 2) Pending (Draft): reassign to a fresh scoped Lead.
    const assignScopedRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'scoped', label: 'Orch-Lead-1', provider: 'claude' }),
    });
    expect(assignScopedRes.status).toBe(200);
    const assignedScoped = await assignScopedRes.json() as { leadAgentId: string; leadMode: string; binding?: { kind: string } };
    expect(assignedScoped.leadMode).toBe('scoped');
    expect(assignedScoped.binding?.kind).toBe('scoped_worker');

    // Issue grant and start the run.
    const grantRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/grant`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ allowScopedWorkers: true, expiresAt: futureGrantExpiry() }),
    });
    expect(grantRes.status).toBe(200);

    const startRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(startRes.status).toBe(200);

    // 3) Running: MUST refuse 409 CONFLICT!
    const midFlightRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-kepler-2' }),
    });
    expect(midFlightRes.status).toBe(409);

    // 4) Paused (with zero active/uncertain dispatches): reassign ALLOWED!
    const pauseRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'paused' }),
    });
    expect(pauseRes.status).toBe(200);

    const reassignPausedRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-kepler-2' }),
    });
    expect(reassignPausedRes.status).toBe(200);
    const reassignedPaused = await reassignPausedRes.json() as { leadAgentId: string; leadMode: string };
    expect(reassignedPaused.leadAgentId).toBe(toPersistentAgentId('sess-kepler-2'));
    expect(reassignedPaused.leadMode).toBe('existing');

    // 5) Confirmed Stopped (cancelled with zero uncertain dispatches): reassign ALLOWED!
    const stopConfirmedRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/stop`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ reason: 'Owner stopped cleanly' }),
    });
    expect(stopConfirmedRes.status).toBe(200);
    const reassignStoppedRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-orion-1' }),
    });
    expect(reassignStoppedRes.status).toBe(200);

    // 6) Unconfirmed custody (stop_unconfirmed / executionUncertain / resourceReleaseUnconfirmed): MUST refuse 409 CONFLICT!
    const run2Res = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Uncertain Custody Run',
        projectId: 'proj-lattice',
        coordinatorAgentId: 'sess-orion-1',
        grant: { allowScopedWorkers: true, expiresAt: futureGrantExpiry() },
      }),
    });
    const { run: run2 } = await run2Res.json() as { run: { id: string } };
    await h.app.request(`/native-hosts/swarm/runs/${run2.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    const taskRes = await h.app.request('/native-hosts/swarm/tasks', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ runId: run2.id, title: 'Active work', description: 'In flight' }),
    });
    const { task } = await taskRes.json() as { task: { id: string } };
    const dispatchRes = await h.app.request(`/native-hosts/swarm/runs/${run2.id}/dispatch`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(dispatchRes.status).toBe(200);

    // Force unconfirmed stop -> executionState='uncertain' & resourceState='release_unconfirmed'
    h.interruptMode = 'unconfirmed';
    const stopUncertainRes = await h.app.request(`/native-hosts/swarm/runs/${run2.id}/stop`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ reason: 'Timeout test' }),
    });
    expect(stopUncertainRes.status).toBe(200);
    const stopUncertain = await stopUncertainRes.json() as { result: { stopState: string } };
    expect(stopUncertain.result.stopState).toBe('stop_unconfirmed');

    // Lead reassignment MUST be refused 409 while uncertain custody persists!
    const blockedByCustodyRes = await h.app.request(`/native-hosts/swarm/runs/${run2.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-kepler-2' }),
    });
    expect(blockedByCustodyRes.status).toBe(409);

    const stateAfterUncertain = await (await h.app.request('/native-hosts/swarm/state')).json() as SwarmStateResponse;
    const run2State = stateAfterUncertain.runs.find((r) => r.id === run2.id)!;
    expect(run2State.hasUncertainCustody).toBe(true);
    expect(run2State.canReassignLead).toBe(false);
  });

  it('issues/revokes scoped RunGrant with optional unbounded limits and adds unbounded scoped workers + explicit opt-in existing-agent attach', async () => {
    const h = await createR11bHarness();

    const createRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Unbounded Worker Deck Run',
        projectId: 'proj-lattice',
        coordinatorAgentId: 'sess-orion-1',
      }),
    });
    const { run } = await createRes.json() as { run: { id: string } };

    // Before grant: Start Run fails closed (403 AUTHORITY_DENIED).
    const startWithoutGrant = await h.app.request(`/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(startWithoutGrant.status).toBe(403);

    // Issue scoped RunGrant with maxAgents & maxParallel OMITTED (unbounded!).
    const issueGrantRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/grant`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        allowScopedWorkers: true,
        allowedTools: ['provision_worker', 'dispatch_task', 'read_file', 'edit_worktree', 'run_targeted_tests'],
        allowedRepos: ['proj-lattice'],
        expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
      }),
    });
    expect(issueGrantRes.status).toBe(200);
    const issued = await issueGrantRes.json() as { grant: { state: string; maxAgents?: number; maxParallel?: number } };
    expect(issued.grant.state).toBe('active');
    expect(issued.grant.maxAgents).toBeUndefined();
    expect(issued.grant.maxParallel).toBeUndefined();

    // Add 6 fresh scoped workers — unbounded when maxAgents is unset!
    for (let i = 1; i <= 6; i += 1) {
      const addWorkerRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
        method: 'POST',
        headers: approvedHeaders(),
        body: JSON.stringify({ label: `Builder-${i}`, provider: i % 2 === 0 ? 'local' : 'codex' }),
      });
      expect(addWorkerRes.status).toBe(200);
      const added = await addWorkerRes.json() as { lifecycleKind: string; binding: { worktreePath: string } };
      expect(added.lifecycleKind).toBe('scoped_worker');
      expect(added.binding.worktreePath).toContain(run.id);
    }

    // Explicitly attach an existing managed agent (opt-in R11a) preserving its identity & history.
    const attachRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ attachAgentId: 'sess-kepler-2' }),
    });
    expect(attachRes.status).toBe(200);
    const attached = await attachRes.json() as {
      lifecycleKind: string;
      binding: { agentId: string; preservedIdentity?: { title: string; configVersion?: number } };
    };
    expect(attached.lifecycleKind).toBe('attached_existing');
    expect(attached.binding.agentId).toBe(toPersistentAgentId('sess-kepler-2'));
    expect(attached.binding.preservedIdentity?.title).toBe('Kepler Reviewer');
    expect(attached.binding.preservedIdentity?.configVersion).toBe(3);

    // Retired cursor attach is refused (403).
    const cursorAttachRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ attachAgentId: 'sess-cursor-retired' }),
    });
    expect(cursorAttachRes.status).toBe(403);

    // State reflects 7 worker bindings and active unbounded grant.
    const state = await (await h.app.request('/native-hosts/swarm/state')).json() as SwarmStateResponse;
    const targetRun = state.runs.find((r) => r.id === run.id)!;
    expect(targetRun.bindings).toHaveLength(7);
    expect(targetRun.grant?.state).toBe('active');
    expect(targetRun.grant?.maxAgents).toBeUndefined();
    expect(targetRun.grant?.maxParallel).toBeUndefined();

    // Revoke RunGrant -> fences further starts and worker provisioning!
    const revokeRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/grant/revoke`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ reason: 'Owner revoked grant' }),
    });
    expect(revokeRes.status).toBe(200);
    const revoked = await revokeRes.json() as { grant: { state: string; revokedAt?: string } };
    expect(revoked.grant.state).toBe('revoked');
    expect(revoked.grant.revokedAt).toBeTruthy();

    const startAfterRevoke = await h.app.request(`/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(startAfterRevoke.status).toBe(403);
  });

  it('P1-1 + P2-1: fails closed on initialStatus: running without RunGrant (0 orphaned runs), supports initialStatus: running + leadMode: scoped + valid grant, and preserves draft attachAgentIds when Grant Pending', async () => {
    const h = await createR11bHarness();

    // P1-1(a): initialStatus='running' without grant (no teamId) -> 403 AUTHORITY_DENIED, ZERO runs created.
    const noGrantRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Grantless Running Attempt',
        projectId: 'proj-lattice',
        initialStatus: 'running',
      }),
    });
    expect(noGrantRes.status).toBe(403);
    expect(h.facade.runs.listRecentRuns(25)).toHaveLength(0);

    // P1-1(a2): initialStatus='running' without grant (WITH teamId) -> 403 AUTHORITY_DENIED, ZERO runs created.
    const noGrantTeamRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Grantless Running With Team Attempt',
        projectId: 'proj-lattice',
        teamId: 'team-alpha',
        initialStatus: 'running',
      }),
    });
    expect(noGrantTeamRes.status).toBe(403);
    expect(h.facade.runs.listRecentRuns(25)).toHaveLength(0);

    // P1-1(b): initialStatus='running' + leadMode='scoped' + valid grant (no teamId) -> 200 with Lead assigned AND run started.
    const runningScopedRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Scoped Lead Started Run',
        projectId: 'proj-lattice',
        initialStatus: 'running',
        leadMode: 'scoped',
        leadSpec: { label: 'Scoped-Lead-Start', provider: 'claude' },
        grant: { allowScopedWorkers: true, expiresAt: futureGrantExpiry() },
      }),
    });
    expect(runningScopedRes.status).toBe(200);
    const runningScoped = await runningScopedRes.json() as { run: { id: string; status: string }; leadAgentId?: string };
    expect(runningScoped.run.status).toBe('running');
    expect(runningScoped.leadAgentId).toBeTruthy();

    // P2-1: Draft creation with Grant Pending + top-level opt-in attachAgentIds preserves attachments (never silently dropped).
    const draftAttachRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Draft With Opt-In Attached Worker',
        projectId: 'proj-lattice',
        initialStatus: 'pending',
        attachAgentIds: ['sess-kepler-2'],
      }),
    });
    expect(draftAttachRes.status).toBe(200);
    const draftAttached = await draftAttachRes.json() as { run: { id: string; status: string } };
    expect(draftAttached.run.status).toBe('pending');
    const state = await (await h.app.request('/native-hosts/swarm/state')).json() as SwarmStateResponse;
    const draftRun = state.runs.find((r) => r.id === draftAttached.run.id)!;
    expect(draftRun.grant).toBeUndefined();
    expect(draftRun.bindings.some((b) => b.agentId === toPersistentAgentId('sess-kepler-2') && b.kind === 'attached_existing')).toBe(true);

    // P2-2 + BC-5 HTTP guard: POST /annotations/reconcile fails closed (403 FORBIDDEN) for a project without a registered git repository root,
    // and rejects forbidden/unknown fields like allowV7Migration with 400 INVALID_INPUT.
    const rootlessReconcileRes = await h.app.request('/native-hosts/swarm/annotations/reconcile', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'proj-lattice',
        repositoryKey: 'repo-lattice',
        previousRevisionRef: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        nextRevisionRef: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        filePath: 'src/index.ts',
        reanchor: true,
      }),
    });
    expect(rootlessReconcileRes.status).toBe(403);

    const unknownFieldReconcileRes = await h.app.request('/native-hosts/swarm/annotations/reconcile', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'proj-lattice',
        repositoryKey: 'repo-lattice',
        previousRevisionRef: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        nextRevisionRef: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        filePath: 'src/index.ts',
        reanchor: true,
        allowV7Migration: true,
      }),
    });
    expect(unknownFieldReconcileRes.status).toBe(400);
  });

  it('BB-3 RED/GREEN: enforces trusted allowedTools/allowedRepos on real HTTP routes (no caller hints), server-side required Lead on start, and blocks manual wake reuse of revoked/expired run grants', async () => {
    const h = await createR11bHarness();

    // 1) POST /runs with initialStatus='running' and valid grant but NO Lead MUST fail closed 409 with 0 orphaned runs!
    const noLeadCreateRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Leadless Running Attempt',
        projectId: 'proj-lattice',
        initialStatus: 'running',
        grant: { allowScopedWorkers: true, expiresAt: futureGrantExpiry() },
      }),
    });
    expect(noLeadCreateRes.status).toBe(409);
    expect(h.facade.runs.listRecentRuns(25)).toHaveLength(0);

    // 2) Draft with valid grant but NO Lead -> PATCH status='running' MUST fail closed 409!
    const draftRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Trusted Scope & Lead Server Enforcement',
        projectId: 'proj-lattice',
        grant: {
          allowScopedWorkers: true,
          allowedTools: ['check_updates'],
          allowedRepos: ['proj-lattice'],
          expiresAt: futureGrantExpiry(),
        },
      }),
    });
    expect(draftRes.status).toBe(200);
    const { run } = await draftRes.json() as { run: { id: string } };

    const startNoLead = await h.app.request(`/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(startNoLead.status).toBe(409);

    // Assign Lead -> Start now succeeds (200)!
    const assignLeadRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-orion-1' }),
    });
    expect(assignLeadRes.status).toBe(200);

    const startWithLead = await h.app.request(`/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(startWithLead.status).toBe(200);

    // Create ready task for dispatch scope testing.
    const taskRes = await h.app.request('/native-hosts/swarm/tasks', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ runId: run.id, title: 'Scope-checked task', description: 'Must enforce grant' }),
    });
    expect(taskRes.status).toBe(200);
    const { task } = await taskRes.json() as { task: { id: string } };

    // 3) Real HTTP route omits toolName/repoKey, yet grant.allowedTools=['check_updates'] omits 'provision_worker' and 'dispatch_task':
    //    BOTH POST /workers and POST /dispatch MUST fail closed 403 AUTHORITY_DENIED!
    const badToolWorker = await h.app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ label: 'Disallowed-Tool-Worker' }),
    });
    expect(badToolWorker.status).toBe(403);

    const badToolDispatch = await h.app.request(`/native-hosts/swarm/runs/${run.id}/dispatch`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(badToolDispatch.status).toBe(403);

    // 4) Re-authorize grant allowing dispatch_task + provision_worker, but for an UNRELATED repo ('repo:other-project'):
    //    Real HTTP dispatch & worker provisioning MUST fail closed 403 AUTHORITY_DENIED!
    const wrongRepoGrant = await h.app.request(`/native-hosts/swarm/runs/${run.id}/grant`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        allowScopedWorkers: true,
        allowedTools: ['dispatch_task', 'provision_worker'],
        allowedRepos: ['repo:other-project'],
        expiresAt: futureGrantExpiry(),
      }),
    });
    expect(wrongRepoGrant.status).toBe(200);

    const badRepoWorker = await h.app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ label: 'Disallowed-Repo-Worker' }),
    });
    expect(badRepoWorker.status).toBe(403);

    const badRepoDispatch = await h.app.request(`/native-hosts/swarm/runs/${run.id}/dispatch`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(badRepoDispatch.status).toBe(403);

    // 5) Re-authorize grant matching actual project ('proj-lattice') -> real HTTP dispatch succeeds (200)!
    const goodGrant = await h.app.request(`/native-hosts/swarm/runs/${run.id}/grant`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        allowScopedWorkers: true,
        allowedTools: ['dispatch_task', 'provision_worker'],
        allowedRepos: ['proj-lattice'],
        expiresAt: futureGrantExpiry(),
      }),
    });
    expect(goodGrant.status).toBe(200);

    const okDispatch = await h.app.request(`/native-hosts/swarm/runs/${run.id}/dispatch`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(okDispatch.status).toBe(200);

    // 6) Revoking the run grant blocks manual mailbox wake targeting that run (never reuses revoked grant)!
    await h.app.request(`/native-hosts/swarm/runs/${run.id}/grant/revoke`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ reason: 'Revoke before manual wake' }),
    });
    const manualWakeAfterRevoke = await h.app.request('/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: 'sess-orion-1',
        kind: 'wake_notice',
        text: 'Attempt wake on revoked run',
        runId: run.id,
        wake: true,
      }),
    });
    expect(manualWakeAfterRevoke.status).toBe(403);
  });

  it('Q2 RED/GREEN (HTTP routes): rejects missing/empty/malformed/past/now expiresAt with 400 INVALID_INPUT (0 orphaned runs), fails closed on legacy indefinite SQLite grant, keeps Stop/state open, and re-enables via explicit owner renewal', async () => {
    const h = await createR11bHarness();

    // 1) POST /runs with inline grant missing/empty/malformed/past expiresAt MUST fail 400 INVALID_INPUT with 0 orphaned runs!
    const badInlineGrants: Array<Record<string, unknown>> = [
      { allowScopedWorkers: true },
      { allowScopedWorkers: true, expiresAt: '' },
      { allowScopedWorkers: true, expiresAt: '   ' },
      { allowScopedWorkers: true, expiresAt: 'not-a-timestamp' },
      { allowScopedWorkers: true, expiresAt: new Date(Date.now() - 60_000).toISOString() },
    ];
    for (const badGrant of badInlineGrants) {
      const res = await h.app.request('/native-hosts/swarm/runs', {
        method: 'POST',
        headers: approvedHeaders(),
        body: JSON.stringify({
          title: 'Invalid Inline Grant Run',
          projectId: 'proj-lattice',
          coordinatorAgentId: 'sess-orion-1',
          grant: badGrant,
        }),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { code?: string };
      expect(body.code).toBe('INVALID_INPUT');
    }
    expect(h.facade.runs.listRecentRuns(25)).toHaveLength(0);

    // 2) Create Draft run, then POST /runs/:id/grant with missing/empty/malformed/past expiresAt -> 400 INVALID_INPUT!
    const draftRes = await h.app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Q2 Route Validation Run',
        projectId: 'proj-lattice',
        coordinatorAgentId: 'sess-orion-1',
      }),
    });
    expect(draftRes.status).toBe(200);
    const { run } = await draftRes.json() as { run: { id: string } };

    for (const badGrant of badInlineGrants) {
      const grantRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/grant`, {
        method: 'POST',
        headers: approvedHeaders(),
        body: JSON.stringify(badGrant),
      });
      expect(grantRes.status).toBe(400);
      const body = await grantRes.json() as { code?: string };
      expect(body.code).toBe('INVALID_INPUT');
    }

    // 3) Persist a legacy indefinite grant (missing expiresAt) directly in SQLite:
    //    GET /state surfaces state='expired' (NEVER 'active'), and Start/provision/dispatch/wake ALL fail closed 403!
    h.owner.db.rawDb
      .prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)')
      .run(
        `orch_v2:run_grant:${run.id}`,
        JSON.stringify({
          runId: run.id,
          authorizedBy: 'legacy-owner',
          authorizedAt: new Date(Date.now() - 120_000).toISOString(),
          allowScopedWorkers: true,
          autoWakeCoordinator: true,
        }),
      );

    const legacyState = await (await h.app.request('/native-hosts/swarm/state')).json() as SwarmStateResponse;
    expect(legacyState.runs.find((r) => r.id === run.id)?.grant?.state).toBe('expired');

    const startLegacy = await h.app.request(`/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(startLegacy.status).toBe(403);

    const workerLegacy = await h.app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ label: 'Blocked-Legacy' }),
    });
    expect(workerLegacy.status).toBe(403);

    // 4) Explicit owner renewal with finite future expiresAt (180 min — no arbitrary 45-min max!) re-enables execution!
    const renewRes = await h.app.request(`/native-hosts/swarm/runs/${run.id}/grant`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        allowScopedWorkers: true,
        expiresAt: futureGrantExpiry(180 * 60_000),
      }),
    });
    expect(renewRes.status).toBe(200);
    const renewed = await renewRes.json() as { grant: { state: string; expiresAt?: string; maxAgents?: number } };
    expect(renewed.grant.state).toBe('active');
    expect(renewed.grant.expiresAt).toBeTruthy();
    expect(renewed.grant.maxAgents).toBeUndefined();

    const startRenewed = await h.app.request(`/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(startRenewed.status).toBe(200);

    // 5) Expire the persisted grant -> new worker/dispatch/wake are denied (403), while GET /state & Stop Run succeed (200)!
    const currentGrant = h.facade.getRunGrant(run.id)!;
    h.owner.db.rawDb
      .prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)')
      .run(
        `orch_v2:run_grant:${run.id}`,
        JSON.stringify({ ...currentGrant, expiresAt: new Date(Date.now() - 5_000).toISOString() }),
      );

    const taskRes = await h.app.request('/native-hosts/swarm/tasks', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ runId: run.id, title: 'Expired task', description: 'Must be denied' }),
    });
    const { task } = await taskRes.json() as { task: { id: string } };

    const expiredDispatch = await h.app.request(`/native-hosts/swarm/runs/${run.id}/dispatch`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(expiredDispatch.status).toBe(403);

    const expiredWake = await h.app.request('/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: 'sess-orion-1',
        kind: 'wake_notice',
        text: 'Wake on expired grant',
        runId: run.id,
        wake: true,
      }),
    });
    expect(expiredWake.status).toBe(403);

    const stateExpired = await h.app.request('/native-hosts/swarm/state');
    expect(stateExpired.status).toBe(200);
    expect(((await stateExpired.json()) as SwarmStateResponse).runs.find((r) => r.id === run.id)?.grant?.state).toBe('expired');

    const stopExpired = await h.app.request(`/native-hosts/swarm/runs/${run.id}/stop`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ reason: 'Owner stops expired run cleanly' }),
    });
    expect(stopExpired.status).toBe(200);
  });

  it('BB-3 RED/GREEN (two real registered repos on disk): enforces strict actual scope binding across attach, Lead, dispatch, wake, spoofed worktreePath, wrong task.projectId, stale CWD change, and symlink escape', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-bb3-two-repos-'));
    tempDirs.push(dir);
    const repoA = path.join(dir, 'repo-a');
    const repoB = path.join(dir, 'repo-b');
    const repoAWorkerDir = path.join(repoA, 'wt-a');
    const repoBWorkerDir = path.join(repoB, 'wt-b');
    const externalWorktreeA = path.join(dir, 'ext-wt-a');
    const symlinkEscapeInA = path.join(repoA, 'escape-to-b');
    fs.mkdirSync(repoAWorkerDir, { recursive: true });
    fs.mkdirSync(repoBWorkerDir, { recursive: true });
    fs.mkdirSync(externalWorktreeA, { recursive: true });
    createDirLink(repoB, symlinkEscapeInA);

    const owner = await LatticePersistenceOwner.open(path.join(dir, 'data'));
    activeOwners.push(owner);

    const projects = [
      { id: 'repo-a', name: 'Repo Alpha', rootPath: repoA },
      { id: 'repo-b', name: 'Repo Beta', rootPath: repoB },
    ];

    const sessions: Array<ManagedSessionLike & { execution: string; cwd?: string }> = [
      {
        id: 'sess-lead-a',
        title: 'Lead Repo A',
        provider: 'claude',
        projectId: 'repo-a',
        cwd: repoA,
        configVersion: 2,
        execution: 'idle',
      },
      {
        id: 'sess-worker-a',
        title: 'Worker Repo A',
        provider: 'codex',
        projectId: 'repo-a',
        cwd: repoAWorkerDir,
        configVersion: 3,
        execution: 'idle',
      },
      {
        id: 'sess-worker-b',
        title: 'Worker Repo B',
        provider: 'codex',
        projectId: 'repo-b',
        cwd: repoBWorkerDir,
        configVersion: 4,
        execution: 'idle',
      },
      {
        id: 'sess-spoofed-proj',
        title: 'Spoofed Repo A Label Running In B',
        provider: 'codex',
        projectId: 'repo-a',
        cwd: repoBWorkerDir,
        configVersion: 1,
        execution: 'idle',
      },
      {
        id: 'sess-symlink-escape',
        title: 'Symlink Escape Session',
        provider: 'codex',
        projectId: 'repo-a',
        cwd: symlinkEscapeInA,
        configVersion: 1,
        execution: 'idle',
      },
      {
        id: 'sess-no-cwd',
        title: 'Missing CWD Session',
        provider: 'codex',
        projectId: 'repo-a',
        execution: 'idle',
      },
      {
        id: 'sess-ext-wt-a',
        title: 'Verified External Worktree A',
        provider: 'codex',
        projectId: 'repo-a',
        cwd: externalWorktreeA,
        configVersion: 7,
        execution: 'idle',
      },
    ];

    const sendCalls: Array<{ readonly sessionId: string; readonly text: string }> = [];
    const managedTarget: ManagedWakeTarget = {
      list: () => sessions,
      send: vi.fn(async (sessionId: string, input: { idempotencyKey: string; text: string }, opts?: { onlyIf?: () => string | undefined }) => {
        const refusal = opts?.onlyIf?.();
        if (refusal) {
          throw coded(refusal, 'CONFLICT');
        }
        sendCalls.push({ sessionId, text: input.text });
        return { id: `act_bb3_${sendCalls.length}`, delivery: 'acknowledged' };
      }),
      interrupt: vi.fn(async () => ({ ok: true, confirmed: true })),
    };

    const ownerVerifier = createAppHumanOwnerVerifier({
      expectedApprovalToken: () => APPROVAL_TOKEN,
      expectedOwnerId: 'owner',
    });
    const facade = new OrchestrationV2Facade({
      db: owner.db,
      verifyHumanOwner: ownerVerifier,
      getManaged: () => managedTarget,
    });
    // Wire verified external worktree check for repo-a.
    facade.dispatcher.setScopeResolvers({
      isAgentWorktree: (wtPath, rootPath) =>
        fs.realpathSync.native(wtPath).toLowerCase() === fs.realpathSync.native(externalWorktreeA).toLowerCase()
        && fs.realpathSync.native(rootPath).toLowerCase() === fs.realpathSync.native(repoA).toLowerCase(),
    });

    const hosts: SwarmNativeHostsLike = {
      flags: { ...DEFAULT_NATIVE_HOST_FLAGS, shadowDb: true, orchestrationV2: true },
      orchestrationV2: facade,
      revisionReviews: undefined,
      worktreePool: undefined,
      supervisedRuntimeHost: undefined,
    };
    const app = new Hono();
    registerSwarmRoutes(app, {
      getNativeHosts: () => hosts,
      getManaged: () => managedTarget,
      getProjects: () => projects,
      getIssues: () => undefined,
      getPause: () => undefined,
      requireApproval: makeRequireApproval(),
    });

    // Create Repo A run with Lead A and grant permitting ONLY Repo A.
    const createRes = await app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Repo A Strict Scope Run',
        projectId: 'repo-a',
        coordinatorAgentId: 'sess-lead-a',
        grant: {
          allowScopedWorkers: false,
          allowedTools: ['dispatch_task', 'wake_coordinator'],
          allowedRepos: ['repo-a'],
          expiresAt: futureGrantExpiry(),
        },
      }),
    });
    expect(createRes.status).toBe(200);
    const { run } = await createRes.json() as { run: { id: string } };

    // 1) Refuses Repo B Lead assignment and symlink-escape Lead assignment via PATCH /runs/:id/lead!
    const badLeadB = await app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-worker-b' }),
    });
    expect(badLeadB.status).toBe(403);

    const badLeadSymlink = await app.request(`/native-hosts/swarm/runs/${run.id}/lead`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ mode: 'existing', coordinatorAgentId: 'sess-symlink-escape' }),
    });
    expect(badLeadSymlink.status).toBe(403);

    // 2) Refuses attaching Repo B session, spoofed-project session running in Repo B, symlink-escape session,
    //    caller-spoofed worktreePath pointing to Repo A while real CWD is Repo B, and session missing CWD!
    const attachB = await app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ attachAgentId: 'sess-worker-b' }),
    });
    expect(attachB.status).toBe(403);

    const attachSpoofedLabel = await app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ attachAgentId: 'sess-worker-b', worktreePath: repoAWorkerDir }),
    });
    expect(attachSpoofedLabel.status).toBe(403);

    const attachSpoofedProj = await app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ attachAgentId: 'sess-spoofed-proj' }),
    });
    expect(attachSpoofedProj.status).toBe(403);

    const attachSymlink = await app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ attachAgentId: 'sess-symlink-escape' }),
    });
    expect(attachSymlink.status).toBe(403);

    const attachNoCwd = await app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ attachAgentId: 'sess-no-cwd' }),
    });
    expect(attachNoCwd.status).toBe(409);

    // Also refuse caller-labeled Repo A attachWorktreePaths via POST /runs/:id/grant for a Repo B session!
    const grantSpoofedAttach = await app.request(`/native-hosts/swarm/runs/${run.id}/grant`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        allowScopedWorkers: false,
        allowedTools: ['dispatch_task', 'wake_coordinator'],
        allowedRepos: ['repo-a'],
        attachAgentIds: ['sess-worker-b'],
        attachWorktreePaths: { 'sess-worker-b': repoAWorkerDir },
        expiresAt: futureGrantExpiry(),
      }),
    });
    expect(grantSpoofedAttach.status).toBe(403);

    // 3) Legitimate Repo A worker AND verified external worktree A attach cleanly and preserve prior identity!
    const attachA = await app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ attachAgentId: 'sess-worker-a' }),
    });
    expect(attachA.status).toBe(200);
    const attachedA = await attachA.json() as { binding: { worktreePath: string; preservedIdentity?: { title: string; configVersion?: number } } };
    expect(attachedA.binding.worktreePath.toLowerCase()).toBe(fs.realpathSync.native(repoAWorkerDir).toLowerCase());
    expect(attachedA.binding.preservedIdentity).toMatchObject({ title: 'Worker Repo A', configVersion: 3 });

    const attachExtA = await app.request(`/native-hosts/swarm/runs/${run.id}/workers`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ attachAgentId: 'sess-ext-wt-a' }),
    });
    expect(attachExtA.status).toBe(200);

    // Start the run.
    const startRes = await app.request(`/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(startRes.status).toBe(200);

    // 4) Wrong task.projectId (Repo B) inside Repo A run -> refused 403 at dispatch, 0 provider sends!
    const badTaskRes = await app.request('/native-hosts/swarm/tasks', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        runId: run.id,
        projectId: 'repo-b',
        title: 'Cross-repo task',
        description: 'Must never execute in Repo A run',
        assignedAgentId: 'sess-worker-a',
      }),
    });
    expect(badTaskRes.status).toBe(200);
    const { task: badTask } = await badTaskRes.json() as { task: { id: string } };

    const badTaskDispatch = await app.request(`/native-hosts/swarm/runs/${run.id}/dispatch`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ taskId: badTask.id, agentId: 'sess-worker-a' }),
    });
    expect(badTaskDispatch.status).toBe(403);
    expect(sendCalls).toHaveLength(0);

    // 5) Valid Repo A task dispatches cleanly to Repo A worker!
    const goodTaskRes = await app.request('/native-hosts/swarm/tasks', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        runId: run.id,
        projectId: 'repo-a',
        title: 'Legit Repo A task',
        description: 'Runs in Repo A',
        assignedAgentId: 'sess-worker-a',
      }),
    });
    const { task: goodTask } = await goodTaskRes.json() as { task: { id: string } };
    const goodDispatch = await app.request(`/native-hosts/swarm/runs/${run.id}/dispatch`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ taskId: goodTask.id, agentId: 'sess-worker-a' }),
    });
    expect(goodDispatch.status).toBe(200);
    expect(sendCalls).toHaveLength(1);

    // 6) Stale binding: attached session's live cwd later changes from Repo A to Repo B -> refused at BOTH dispatch AND wake!
    const workerASession = sessions.find((s) => s.id === 'sess-worker-a')!;
    workerASession.cwd = repoBWorkerDir;

    const staleTaskRes = await app.request('/native-hosts/swarm/tasks', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        runId: run.id,
        projectId: 'repo-a',
        title: 'Task after session CWD drifted to Repo B',
        description: 'Must fail closed on stale binding',
        assignedAgentId: 'sess-worker-a',
      }),
    });
    const { task: staleTask } = await staleTaskRes.json() as { task: { id: string } };
    const staleDispatch = await app.request(`/native-hosts/swarm/runs/${run.id}/dispatch`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ taskId: staleTask.id, agentId: 'sess-worker-a' }),
    });
    expect(staleDispatch.status).toBe(403);
    expect(sendCalls).toHaveLength(1); // ZERO additional provider sends!

    // Wake validation ALSO refuses drifted session!
    const staleWake = await app.request('/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: 'sess-worker-a',
        kind: 'wake_notice',
        text: 'Wake drifted worker',
        runId: run.id,
        wake: true,
      }),
    });
    expect(staleWake.status).toBe(403);

    // 7) Lead session drifts via symlink into Repo B -> completion wake validation refuses!
    const leadASession = sessions.find((s) => s.id === 'sess-lead-a')!;
    leadASession.cwd = symlinkEscapeInA;
    expect(
      facade.dispatcher.validateWakeGrant(run.id, {
        recipientAgentId: toPersistentAgentId('sess-lead-a'),
        taskId: goodTask.id,
        messageKind: 'worker_done',
        senderKind: 'worker',
      }),
    ).toMatch(/outside|authorized|unauthorized/i);

    // Zero custody loss: Stop Run still completes cleanly!
    const stopRes = await app.request(`/native-hosts/swarm/runs/${run.id}/stop`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ reason: 'Finish BB-3 two-repo proof' }),
    });
    expect(stopRes.status).toBe(200);
  });
});
