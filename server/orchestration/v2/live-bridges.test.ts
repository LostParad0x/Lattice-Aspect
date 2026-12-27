import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { issueCreateSchema, type IssueActor, type IssueCreateInput } from '../../../shared/issues.js';
import { canonicalManagedAgentId } from '../../agents/agent-id.js';
import { DEFAULT_NATIVE_HOST_FLAGS } from '../../native-hosts/flags.js';
import { readLatticeSchemaMarker } from '../../db/data-schema.js';
import { LatticePersistenceOwner } from '../../db/persistence-owner.js';
import { gitExecutable } from '../../lib/git-safety.js';
import { coded } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { RevisionReviewStore } from '../revision-reviews.js';
import {
  createIssueServiceBacklogAdapter,
  createManagedWakeDispatchAdapter,
  ensureOwnerReviewAgent,
  fromPersistentAgentId,
  listAgentIdAliases,
  matchesManagedSessionAgentId,
  OWNER_REVIEW_AGENT_ID,
  resolvePersistentAgentId,
  resolveRealProjectId,
  syncManagedAgentsToRegistry,
  toContractProjectId,
  toLegacyPersistentAgentId,
  toPersistentAgentId,
  type IssueCreatorTarget,
  type ManagedSessionLike,
  type ManagedWakeTarget,
} from './live-bridges.js';
import { createAppHumanOwnerVerifier } from './owner-verifier.js';
import { registerSwarmRoutes, type SwarmNativeHostsLike, type SwarmStateResponse } from './routes.js';
import { OrchestrationV2Facade, OrchestrationV2FacadeError } from './service-facade.js';

const APPROVAL_TOKEN = 'test-approval-token-9b7a2f1c4d8e6a30';
const TRUSTED_ORIGIN = 'http://127.0.0.1:4871';

function initDisposableGitRepo(repoDir: string, files: Record<string, string>): string {
  const git = gitExecutable();
  if (!git) {
    throw new Error('git executable not found on PATH for disposable test repository.');
  }
  fs.mkdirSync(repoDir, { recursive: true });
  const runGit = (args: string[]) =>
    execFileSync(git, ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
    }).trim();
  runGit(['init', '-b', 'main']);
  runGit(['config', 'user.name', 'Lattice Test']);
  runGit(['config', 'user.email', 'test@localhost']);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  runGit(['add', '.']);
  runGit(['commit', '-m', 'initial commit']);
  return runGit(['rev-parse', 'HEAD']);
}

interface TempHarness {
  readonly dir: string;
  readonly owner: LatticePersistenceOwner;
  readonly facade: OrchestrationV2Facade;
  readonly reviews: RevisionReviewStore;
  readonly managedSend: ReturnType<typeof vi.fn>;
  readonly managedTarget: ManagedWakeTarget;
  readonly sessions: ManagedSessionLike[];
  readonly createdIssues: Array<{ readonly input: IssueCreateInput; readonly actor: IssueActor; readonly createdKey: string }>;
  readonly issuesTarget: IssueCreatorTarget;
  readonly quarantinedScopes: Set<string>;
  readonly projects: Array<{ readonly id: string; readonly name: string; readonly rootPath?: string }>;
  pauseReason: string | undefined;
}

const activeOwners: LatticePersistenceOwner[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeOwners.length > 0) {
    const owner = activeOwners.pop()!;
    await owner.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createTempHarness(options: { readonly initialPause?: string } = {}): Promise<TempHarness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-act-d-'));
  tempDirs.push(dir);
  const owner = await LatticePersistenceOwner.open(dir);
  activeOwners.push(owner);

  let pauseReason = options.initialPause;
  const projects = [
    { id: 'alpha', name: 'Alpha Workspace' },
    { id: 'proj_beta', name: 'Beta Service' },
  ];
  const sessions: ManagedSessionLike[] = [
    { id: 'sess-claude-1', title: 'Planner Agent', provider: 'claude', projectId: 'alpha', execution: 'idle' },
    { id: 'sess-codex-2', title: 'Builder Agent', provider: 'codex', projectId: 'proj_beta', execution: 'running' },
    { id: 'sess-archived-3', title: 'Archived Agent', provider: 'local', projectId: 'alpha', execution: 'idle', archivedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'sess-cursor-retired', title: 'Old Cursor', provider: 'cursor', projectId: 'alpha', execution: 'idle' },
  ];

  const managedSend = vi.fn(async () => ({ ok: true }));
  const managedTarget: ManagedWakeTarget = {
    list: () => sessions,
    send: managedSend,
  };

  let issueSeq = 0;
  const createdIssues: Array<{ readonly input: IssueCreateInput; readonly actor: IssueActor; readonly createdKey: string }> = [];
  const issuesTarget: IssueCreatorTarget = {
    create: (input: IssueCreateInput, actor: IssueActor) => {
      const validated = issueCreateSchema.parse(input);
      issueSeq += 1;
      const createdKey = `ALP-${issueSeq}`;
      createdIssues.push({ input: validated, actor, createdKey });
      return { issue: { id: `iss_${issueSeq}`, createdKey } };
    },
  };

  const ref: { facade?: OrchestrationV2Facade } = {};
  const wakeAdapter = createManagedWakeDispatchAdapter({
    getManaged: () => managedTarget,
    getWakeNegotiator: () => ref.facade?.wakeNegotiator,
    getPause: () => ({ holding: () => pauseReason }),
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
    createBacklogIssue: createIssueServiceBacklogAdapter({
      getIssues: () => issuesTarget,
      getProjects: () => projects,
    }),
  });
  ref.facade = facade;

  const reviews = new RevisionReviewStore(owner.db, {
    reviewService: facade.reviews,
    routingAdapter: facade.createReviewFindingRoutingAdapter(),
    verifyHumanOwner: ownerVerifier,
  });

  const quarantinedScopes = new Set<string>(['session:stuck-1']);

  return {
    dir,
    owner,
    facade,
    reviews,
    managedSend,
    managedTarget,
    sessions,
    createdIssues,
    issuesTarget,
    quarantinedScopes,
    projects,
    get pauseReason() {
      return pauseReason;
    },
    set pauseReason(next: string | undefined) {
      pauseReason = next;
    },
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

function approvedHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    origin: TRUSTED_ORIGIN,
    'x-agentic-os-approval': APPROVAL_TOKEN,
  };
}

describe('Track D live bridges: deterministic ID mapping', () => {
  it('maps persistent agent IDs to the unified canonical SHA-256 scheme and contract project IDs deterministically', () => {
    expect(toPersistentAgentId('agent_already-valid.1')).toBe('agent_already-valid.1');
    expect(toPersistentAgentId('sess-01')).toBe(canonicalManagedAgentId('sess-01'));
    expect(toPersistentAgentId('sess-01')).toMatch(/^agent_[a-f0-9]{16}$/);
    expect(toPersistentAgentId(toPersistentAgentId('sess-01'))).toBe(canonicalManagedAgentId('sess-01'));

    const fallbackAgentA = toPersistentAgentId('!!!@@@###');
    const fallbackAgentB = toPersistentAgentId('!!!@@@###');
    expect(fallbackAgentA).toMatch(/^agent_[a-f0-9]{16}$/);
    expect(fallbackAgentA).toBe(fallbackAgentB);
    expect(fallbackAgentA).toBe(canonicalManagedAgentId('!!!@@@###'));

    expect(toContractProjectId('proj_existing-9')).toBe('proj_existing-9');
    expect(toContractProjectId('alpha-repo')).toBe('proj_alpha-repo');
    expect(toContractProjectId(toContractProjectId('alpha-repo'))).toBe('proj_alpha-repo');

    const fallbackProj = toContractProjectId('***');
    expect(fallbackProj).toMatch(/^proj_[a-f0-9]{24}$/);
  });

  it('resolves both raw and contract project IDs back to registered projects', () => {
    const projects = [
      { id: 'alpha', name: 'Alpha' },
      { id: 'proj_beta', name: 'Beta' },
    ];
    expect(resolveRealProjectId('alpha', projects)).toBe('alpha');
    expect(resolveRealProjectId('proj_alpha', projects)).toBe('alpha');
    expect(resolveRealProjectId('proj_beta', projects)).toBe('proj_beta');
    expect(resolveRealProjectId('proj_unknown', projects)).toBeUndefined();
    expect(resolveRealProjectId('   ', projects)).toBeUndefined();
  });
});

describe('Track D live bridges: owner reviewer & managed agent registry sync', () => {
  it('syncs non-cursor managed sessions idempotently, disambiguates colliding handles, and excludes cursor', async () => {
    const h = await createTempHarness();

    // Seed pre-existing shadow agent rows (as rooms-sqlite.ts may insert) owning colliding handles.
    const nowIso = new Date().toISOString();
    h.owner.db.rawDb
      .prepare(
        `INSERT INTO agents(
          id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
          preferred_provider, status, config_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'agent_shadow_room_1',
        'planner-agent',
        'Shadow Planner',
        120,
        '',
        JSON.stringify({ role: 'edit', policy: 'workspace', network: 'off' }),
        'standard',
        'claude',
        'active',
        1,
        nowIso,
        nowIso,
      );
    h.owner.db.rawDb
      .prepare(
        `INSERT INTO agents(
          id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
          preferred_provider, status, config_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'agent_shadow_owner_collision',
        'owner-review',
        'Existing Handle Holder',
        10,
        '',
        JSON.stringify({ role: 'review', policy: 'review', network: 'off' }),
        'standard',
        'local',
        'active',
        1,
        nowIso,
        nowIso,
      );

    // Owner review agent disambiguates its handle cleanly and is idempotent.
    const ownerId1 = ensureOwnerReviewAgent(h.owner.db, h.facade.wakeNegotiator);
    const ownerId2 = ensureOwnerReviewAgent(h.owner.db, h.facade.wakeNegotiator);
    expect(ownerId1).toBe(OWNER_REVIEW_AGENT_ID);
    expect(ownerId2).toBe(OWNER_REVIEW_AGENT_ID);
    const ownerRow = h.owner.db.rawDb
      .prepare('SELECT handle, preferred_provider, trust_tier FROM agents WHERE id = ?')
      .get(OWNER_REVIEW_AGENT_ID) as { handle: string; preferred_provider: string; trust_tier: string };
    expect(ownerRow.handle).toBe('owner-review-2');
    expect(ownerRow.preferred_provider).toBe('local');
    expect(ownerRow.trust_tier).toBe('trusted');
    expect(h.facade.wakeNegotiator.getCapability(OWNER_REVIEW_AGENT_ID)?.mode).toBe('notification_only');

    // Sync managed sessions (includes retired 'cursor' which must be excluded).
    const first = syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    expect(first.map((a) => a.managedSessionId)).toEqual(['sess-claude-1', 'sess-codex-2', 'sess-archived-3']);
    expect(first.some((a) => (a.provider as string) === 'cursor')).toBe(false);
    expect(first.find((a) => a.managedSessionId === 'sess-claude-1')?.wakeMode).toBe('native_managed');
    expect(first.find((a) => a.managedSessionId === 'sess-archived-3')?.wakeMode).toBe('disconnected');

    // Disambiguated handle for colliding 'planner-agent'.
    const claudeAgentId = canonicalManagedAgentId('sess-claude-1');
    const codexAgentId = canonicalManagedAgentId('sess-codex-2');
    const plannerRow = h.owner.db.rawDb
      .prepare('SELECT handle, display_name FROM agents WHERE id = ?')
      .get(claudeAgentId) as { handle: string; display_name: string };
    expect(plannerRow.handle).toBe('planner-agent-2');
    expect(plannerRow.display_name).toBe('Planner Agent');

    // Re-sync updates display_name and remains idempotent with zero handle conflicts.
    const updatedSessions: ManagedSessionLike[] = h.sessions.map((s) =>
      s.id === 'sess-claude-1' ? { ...s, title: 'Planner Agent Renamed' } : s,
    );
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: updatedSessions,
    });
    const renamedRow = h.owner.db.rawDb
      .prepare('SELECT handle, display_name FROM agents WHERE id = ?')
      .get(claudeAgentId) as { handle: string; display_name: string };
    expect(renamedRow.handle).toBe('planner-agent-2');
    expect(renamedRow.display_name).toBe('Planner Agent Renamed');

    // Reverse lookup via WakeNegotiator metadata and fallback.
    expect(fromPersistentAgentId(claudeAgentId, h.sessions, h.facade.wakeNegotiator)?.id).toBe('sess-claude-1');
    expect(fromPersistentAgentId(codexAgentId, h.sessions)?.id).toBe('sess-codex-2');
  });
});

describe('Track D live bridges: createManagedWakeDispatchAdapter', () => {
  it('respects pause hold, rejects retired cursor, delivers active sessions, queues archived, and catches send errors', async () => {
    const h = await createTempHarness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });

    const adapter = createManagedWakeDispatchAdapter({
      getManaged: () => h.managedTarget,
      getWakeNegotiator: () => h.facade.wakeNegotiator,
      getPause: () => ({ holding: () => h.pauseReason }),
    });

    const baseMessage = {
      id: 'mail_test001',
      recipientAgentId: canonicalManagedAgentId('sess-claude-1'),
      senderKind: 'human' as const,
      senderId: 'owner',
      kind: 'peer_note' as const,
      payloadJson: JSON.stringify({ text: 'Check PR with key sk-ant-secret12345678901234567890' }),
      status: 'pending' as const,
      createdAt: new Date().toISOString(),
    };
    const nativeCap = { mode: 'native_managed' as const, lastSeenAt: new Date().toISOString(), maxBatchBytes: 65_536 };

    // 1. Paused -> queued_for_pull with 0 send calls.
    h.pauseReason = 'Owner paused everything (sk-ant-secret12345678901234567890)';
    const pausedRes = await adapter.dispatch({ message: baseMessage, capability: nativeCap });
    expect(pausedRes.outcome).toBe('queued_for_pull');
    expect(pausedRes.detail).not.toContain('sk-ant-secret');
    expect(h.managedSend).toHaveBeenCalledTimes(0);

    // 2. Active managed session -> delivered with deterministic idempotency key & redacted prompt.
    h.pauseReason = undefined;
    const deliveredRes = await adapter.dispatch({ message: baseMessage, capability: nativeCap });
    expect(deliveredRes).toEqual({
      outcome: 'delivered',
      mode: 'native_managed',
      detail: 'Dispatched to managed session.',
    });
    expect(h.managedSend).toHaveBeenCalledTimes(1);
    const [targetId, sendInput, sendOpts] = h.managedSend.mock.calls[0]!;
    expect(targetId).toBe('sess-claude-1');
    expect(sendInput.idempotencyKey).toBe('swarm-mail:mail_test001');
    expect(sendInput.text).toContain('[Swarm Mailbox · peer_note · from owner]');
    expect(sendInput.text).not.toContain('sk-ant-secret');
    expect(sendInput.text.length).toBeLessThanOrEqual(16_000);
    expect(typeof sendOpts?.onlyIf).toBe('function');

    // 3. Retired cursor session -> failed with 0 new send calls.
    const cursorRes = await adapter.dispatch({
      message: { ...baseMessage, id: 'mail_cursor01', recipientAgentId: canonicalManagedAgentId('sess-cursor-retired') },
      capability: nativeCap,
    });
    expect(cursorRes.outcome).toBe('failed');
    expect(cursorRes.detail).toContain('cursor');
    expect(h.managedSend).toHaveBeenCalledTimes(1);

    // 4. Archived session -> queued_for_pull disconnected.
    const archivedRes = await adapter.dispatch({
      message: { ...baseMessage, id: 'mail_arch01', recipientAgentId: canonicalManagedAgentId('sess-archived-3') },
      capability: nativeCap,
    });
    expect(archivedRes.outcome).toBe('queued_for_pull');
    expect(archivedRes.mode).toBe('disconnected');
    expect(h.managedSend).toHaveBeenCalledTimes(1);

    // 5. send() throws -> failed with redacted error, never rejects.
    h.managedSend.mockRejectedValueOnce(new Error('Provider boom with token ghp_123456789012345678901234567890123456'));
    const failedRes = await adapter.dispatch({
      message: { ...baseMessage, id: 'mail_boom01' },
      capability: nativeCap,
    });
    expect(failedRes.outcome).toBe('failed');
    expect(failedRes.detail).not.toContain('ghp_1234567890');
  });

  it('refuses ambiguous legacy persistent agent IDs instead of picking first match and fails closed on wake dispatch', async () => {
    const collidingSessions: ManagedSessionLike[] = [
      { id: 'alpha beta', title: 'Alpha Space', provider: 'claude', execution: 'idle' },
      { id: 'alpha/beta', title: 'Alpha Slash', provider: 'codex', execution: 'idle' },
    ];
    expect(toLegacyPersistentAgentId('alpha beta')).toBe('agent_alpha-beta');
    expect(toLegacyPersistentAgentId('alpha/beta')).toBe('agent_alpha-beta');
    expect(matchesManagedSessionAgentId('alpha beta', 'agent_alpha-beta')).toBe(true);

    const res = resolvePersistentAgentId('agent_alpha-beta', collidingSessions);
    expect(res.ok).toBe(false);
    if (!res.ok && res.reason === 'ambiguous') {
      expect(res.candidates.map((c) => c.id)).toEqual(['alpha beta', 'alpha/beta']);
    } else {
      expect.unreachable('Expected ambiguous resolution');
    }
    expect(fromPersistentAgentId('agent_alpha-beta', collidingSessions)).toBeUndefined();
    expect(listAgentIdAliases('agent_alpha-beta', collidingSessions)).not.toContain(canonicalManagedAgentId('alpha beta'));

    const send = vi.fn(async () => ({ ok: true }));
    const adapter = createManagedWakeDispatchAdapter({
      getManaged: () => ({ list: () => collidingSessions, send }),
      getWakeNegotiator: () => undefined,
    });
    const wakeRes = await adapter.dispatch({
      message: {
        id: 'mail_ambig_live_1',
        recipientAgentId: 'agent_alpha-beta',
        senderKind: 'human',
        senderId: 'owner',
        kind: 'peer_note',
        payloadJson: JSON.stringify({ text: 'Do not guess' }),
        status: 'pending',
        createdAt: new Date().toISOString(),
      },
      capability: { mode: 'native_managed', lastSeenAt: new Date().toISOString(), maxBatchBytes: 65_536 },
    });
    expect(send).not.toHaveBeenCalled();
    expect(wakeRes.outcome).toBe('failed');
    expect(wakeRes.detail).toMatch(/ambiguous/i);
  });
});

describe('Track D live bridges: createIssueServiceBacklogAdapter', () => {
  it('handles disabled issues module, unknown project, and real project routing with deterministic idempotency key', async () => {
    const h = await createTempHarness();
    const sampleFinding = {
      id: 'find_abc12345',
      reviewId: 'rev_xyz98765',
      severity: 'advisory' as const,
      criterionRef: 'AC-1: Avoid redundant allocations',
      summary: 'Minor allocation in hot loop',
      evidence: 'Observed 3 allocations per frame',
      status: 'open' as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    // Disabled module -> UNAVAILABLE.
    const disabledAdapter = createIssueServiceBacklogAdapter({
      getIssues: () => undefined,
      getProjects: () => h.projects,
    });
    expect(() =>
      disabledAdapter({
        projectId: 'proj_alpha',
        revisionRef: 'abc1234',
        title: 'Follow up',
        severity: 'advisory',
        finding: sampleFinding,
      }),
    ).toThrowError(OrchestrationV2FacadeError);
    try {
      disabledAdapter({
        projectId: 'proj_alpha',
        revisionRef: 'abc1234',
        title: 'Follow up',
        severity: 'advisory',
        finding: sampleFinding,
      });
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('UNAVAILABLE');
    }

    // Unknown project -> INVALID_INPUT.
    const liveAdapter = createIssueServiceBacklogAdapter({
      getIssues: () => h.issuesTarget,
      getProjects: () => h.projects,
    });
    try {
      liveAdapter({
        projectId: 'proj_nonexistent',
        revisionRef: 'abc1234',
        title: 'Follow up',
        severity: 'advisory',
        finding: sampleFinding,
      });
      expect.unreachable('Expected INVALID_INPUT error');
    } catch (err) {
      expect(err).toBeInstanceOf(OrchestrationV2FacadeError);
      expect((err as OrchestrationV2FacadeError).code).toBe('INVALID_INPUT');
    }

    // Real project via contract ID -> routed: true, standIn: false.
    const result = await liveAdapter({
      projectId: 'proj_alpha',
      revisionRef: 'abc1234',
      title: 'Follow up optimization',
      severity: 'advisory',
      finding: sampleFinding,
    });
    expect(result).toEqual({
      routed: true,
      targetKind: 'backlog_issue',
      targetRef: 'ALP-1',
      standIn: false,
    });
    expect(h.createdIssues).toHaveLength(1);
    expect(h.createdIssues[0]!.input.projectId).toBe('alpha');
    expect(h.createdIssues[0]!.input.idempotencyKey).toBe('swarm-finding:find_abc12345');
    expect(h.createdIssues[0]!.input.type).toBe('improvement');
    expect(h.createdIssues[0]!.input.priority).toBe('low');
    expect(h.createdIssues[0]!.input.labels).toEqual(['swarm-review', 'advisory']);
    expect(h.createdIssues[0]!.actor).toEqual({
      kind: 'owner',
      id: 'owner',
      label: 'Owner (Swarm Review)',
      via: 'page',
    });
  });
});

describe('Track D HTTP swarm routes: full owner-guarded lifecycle', () => {
  function mountSwarmApp(h: TempHarness, options: { readonly enabled?: boolean } = {}): Hono {
    const enabled = options.enabled ?? true;
    const runtimeHostStandIn = {
      listQuarantinedScopes: () => [...h.quarantinedScopes].sort(),
      clearQuarantinedScope: (scope: string, reason: string) => {
        if (!reason.trim()) throw coded('Reason required', 'INVALID_QUARANTINE_CLEAR_REASON');
        return h.quarantinedScopes.delete(scope.trim());
      },
    } as unknown as SwarmNativeHostsLike['supervisedRuntimeHost'];

    const hosts: SwarmNativeHostsLike = {
      flags: {
        ...DEFAULT_NATIVE_HOST_FLAGS,
        orchestrationV2: enabled,
        worktreePool: enabled,
        runtimeHost: enabled,
      },
      orchestrationV2: enabled ? h.facade : undefined,
      revisionReviews: enabled ? h.reviews : undefined,
      worktreePool: undefined,
      supervisedRuntimeHost: enabled ? runtimeHostStandIn : undefined,
    };

    const app = new Hono();
    const api = new Hono();
    registerSwarmRoutes(api, {
      getNativeHosts: () => hosts,
      getManaged: () => h.managedTarget,
      getProjects: () => h.projects,
      getIssues: () => (enabled ? h.issuesTarget : undefined),
      getPause: () => ({ holding: () => h.pauseReason }),
      requireApproval: makeRequireApproval(),
    });
    app.route('/api', api);
    return app;
  }

  it('rejects unapproved or untrusted Origin mutations with 403 and handles switches OFF cleanly', async () => {
    const h = await createTempHarness();

    // 1. Enabled app rejects missing approval & bad Origin with 403.
    const onApp = mountSwarmApp(h, { enabled: true });
    const noApproval = await onApp.request('/api/native-hosts/swarm/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: TRUSTED_ORIGIN },
      body: JSON.stringify({ title: 'Unauthorized Run' }),
    });
    expect(noApproval.status).toBe(403);

    const badOrigin = await onApp.request('/api/native-hosts/swarm/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'x-agentic-os-approval': APPROVAL_TOKEN },
      body: JSON.stringify({ title: 'Evil Origin Run' }),
    });
    expect(badOrigin.status).toBe(403);

    // 2. Disabled app returns 200 on GET /state with flags false, and 409 on mutations.
    const offApp = mountSwarmApp(h, { enabled: false });
    const stateRes = await offApp.request('/api/native-hosts/swarm/state');
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as SwarmStateResponse;
    expect(state.authoritativeStore).toBe('legacy-json');
    expect(state.orchestrationEnabled).toBe(false);
    expect(state.worktreePoolEnabled).toBe(false);
    expect(state.runtimeHostEnabled).toBe(false);
    expect(state.issuesEnabled).toBe(false);
    expect(state.agents.some((a) => (a.provider as string) === 'cursor')).toBe(false);

    const offRun = await offApp.request('/api/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ title: 'Blocked While Off' }),
    });
    expect(offRun.status).toBe(409);
    expect(((await offRun.json()) as { code: string }).code).toBe('CONFLICT');

    const offAnn = await offApp.request('/api/native-hosts/swarm/annotations', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'alpha',
        repositoryKey: 'alpha',
        revisionRef: 'abc1234',
        filePath: 'src/index.ts',
        side: 'after',
        startLine: 1,
        endLine: 2,
        body: 'Note',
      }),
    });
    expect(offAnn.status).toBe(409);

    const offClear = await offApp.request('/api/native-hosts/swarm/runtime-host/quarantine/clear', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ scope: 'session:stuck-1', reason: 'Manual review complete' }),
    });
    expect(offClear.status).toBe(409);
  });

  it('executes end-to-end runs, DAG unblocking, opt-in mailbox wakes, reviews, waivers, issue routing, annotations, quarantine clear, and state sanitization', async () => {
    const h = await createTempHarness();
    const alphaRoot = path.join(h.dir, 'alpha-e2e');
    const alphaRoutesFixture = Array.from({ length: 20 }, (_, i) => `export const routeLine${i + 1} = ${i + 1};`).join('\n') + '\n';
    const alphaHeadRev = initDisposableGitRepo(alphaRoot, {
      'server/orchestration/v2/routes.ts': alphaRoutesFixture,
    });
    const canonicalAlphaRoot = fs.realpathSync.native(alphaRoot);
    h.projects[0] = { id: 'alpha', name: 'Alpha Workspace', rootPath: canonicalAlphaRoot };
    h.sessions[0] = { ...h.sessions[0]!, cwd: canonicalAlphaRoot };
    h.sessions[1] = { ...h.sessions[1]!, projectId: 'alpha', cwd: canonicalAlphaRoot };
    const app = mountSwarmApp(h, { enabled: true });

    // --- 1. Create Run & Transition ---
    const createRunRes = await app.request('/api/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'Activation Sweep Run',
        projectId: 'alpha',
        coordinatorAgentId: 'sess-claude-1',
        initialStatus: 'pending',
        grant: {
          maxDispatches: 10,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      }),
    });
    expect(createRunRes.status).toBe(200);
    const { run } = (await createRunRes.json()) as { run: { id: string; status: string; projectId: string } };
    expect(run.projectId).toBe('proj_alpha');
    expect(run.status).toBe('pending');

    const startRunRes = await app.request(`/api/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(startRunRes.status).toBe(200);
    expect(((await startRunRes.json()) as { run: { status: string } }).run.status).toBe('running');

    // --- 2. Create Dependent Tasks & Unblock on Completion ---
    const t1Res = await app.request('/api/native-hosts/swarm/tasks', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        runId: run.id,
        title: 'Build bridges',
        description: 'Implement live bridges',
        assignedAgentId: 'sess-claude-1',
        acceptanceCriteria: ['All unit tests pass'],
      }),
    });
    expect(t1Res.status).toBe(200);
    const { task: task1 } = (await t1Res.json()) as { task: { id: string; status: string } };
    expect(task1.status).toBe('ready');

    const t2Res = await app.request('/api/native-hosts/swarm/tasks', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        runId: run.id,
        title: 'Run integration checks',
        description: 'Verify routes after bridges',
        assignedAgentId: 'sess-codex-2',
        dependsOnTaskIds: [task1.id],
      }),
    });
    expect(t2Res.status).toBe(200);
    const { task: task2 } = (await t2Res.json()) as { task: { id: string; status: string } };
    expect(task2.status).toBe('blocked');

    const t1Progress = await app.request(`/api/native-hosts/swarm/tasks/${task1.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'in_progress' }),
    });
    expect(t1Progress.status).toBe(200);

    const t1Done = await app.request(`/api/native-hosts/swarm/tasks/${task1.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'completed' }),
    });
    expect(t1Done.status).toBe(200);
    const t1DoneBody = (await t1Done.json()) as { task: { status: string }; unblockedTaskIds: string[] };
    expect(t1DoneBody.task.status).toBe('completed');
    expect(t1DoneBody.unblockedTaskIds).toEqual([task2.id]);

    // --- 3. Mailbox Send (default wake=false vs wake=true) & Ack ---
    const sendNoWakeRes = await app.request('/api/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: canonicalManagedAgentId('sess-claude-1'),
        kind: 'peer_note',
        text: 'Queued note without wake (secret sk-ant-secret12345678901234567890)',
        runId: run.id,
        taskId: task1.id,
      }),
    });
    expect(sendNoWakeRes.status).toBe(200);
    const sendNoWake = (await sendNoWakeRes.json()) as { message: { id: string; status: string; summary: string }; wakeOutcome?: unknown };
    expect(sendNoWake.message.status).toBe('pending');
    expect(sendNoWake.wakeOutcome).toBeUndefined();
    expect(sendNoWake.message.summary).not.toContain('sk-ant-secret');
    expect(h.managedSend).toHaveBeenCalledTimes(0);

    const sendWithWakeRes = await app.request('/api/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: canonicalManagedAgentId('sess-codex-2'),
        kind: 'question',
        text: 'Please review task 2 readiness',
        runId: run.id,
        taskId: task2.id,
        wake: true,
      }),
    });
    expect(sendWithWakeRes.status).toBe(200);
    const sendWithWake = (await sendWithWakeRes.json()) as { message: { id: string; status: string }; wakeOutcome?: { outcome: string } };
    expect(sendWithWake.wakeOutcome?.outcome).toBe('delivered');
    expect(sendWithWake.message.status).toBe('delivered');
    expect(h.managedSend).toHaveBeenCalledTimes(1);
    expect(h.managedSend.mock.calls[0]![0]).toBe('sess-codex-2');
    expect(h.managedSend.mock.calls[0]![1].idempotencyKey).toBe(`swarm-mail:${sendWithWake.message.id}`);

    const ackRes = await app.request('/api/native-hosts/swarm/mailbox/ack', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: canonicalManagedAgentId('sess-claude-1'),
        messageIds: [sendNoWake.message.id],
      }),
    });
    expect(ackRes.status).toBe(200);
    expect(await ackRes.json()).toEqual({
      acknowledgedIds: [sendNoWake.message.id],
      alreadyAcknowledgedIds: [],
    });

    // Cursor target refused on mailbox send.
    const cursorSendRes = await app.request('/api/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: 'sess-cursor-retired',
        kind: 'peer_note',
        text: 'Should be blocked',
      }),
    });
    expect(cursorSendRes.status).toBe(403);

    // --- 4. Review + Blocking Defect + Owner Waiver Decision ---
    const reviewRes = await app.request('/api/native-hosts/swarm/reviews', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'alpha',
        reviewerAgentId: OWNER_REVIEW_AGENT_ID,
        targetRef: 'commit-deadbeef',
        taskId: task1.id,
        acceptanceCriteriaSnapshot: ['AC-1: Safe error handling'],
      }),
    });
    expect(reviewRes.status).toBe(200);
    const { review } = (await reviewRes.json()) as { review: { id: string; verdict: string } };

    const blockingFindingRes = await app.request('/api/native-hosts/swarm/findings', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        reviewId: review.id,
        severity: 'blocking_defect',
        criterionRef: 'AC-1',
        summary: 'Missing timeout guard',
        evidence: 'Observed unbounded wait in handler',
      }),
    });
    expect(blockingFindingRes.status).toBe(200);
    const { finding: blockingFinding } = (await blockingFindingRes.json()) as { finding: { id: string; status: string } };

    // Attempting to approve while blocking_defect is open -> 409 BLOCKING_DEFECT_OPEN.
    const blockedApproveRes = await app.request(`/api/native-hosts/swarm/reviews/${review.id}/verdict`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ verdict: 'approved' }),
    });
    expect(blockedApproveRes.status).toBe(409);
    expect(((await blockedApproveRes.json()) as { code: string }).code).toBe('BLOCKING_DEFECT_OPEN');

    // Owner records waiver decision via POST /decisions -> unblocks approval.
    const decisionRes = await app.request('/api/native-hosts/swarm/decisions', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'alpha',
        scope: 'task',
        targetIds: [task1.id],
        revisionRef: 'commit-deadbeef',
        decisionText: 'Waive timeout guard for this internal activation milestone',
        acceptedRisks: ['Bounded by request layer timeout'],
        waivedFindingIds: [blockingFinding.id],
        reopenConditions: ['Before enabling public endpoint'],
      }),
    });
    expect(decisionRes.status).toBe(200);
    const decisionBody = (await decisionRes.json()) as { decision: Record<string, unknown>; updatedFindingIds: string[] };
    expect(decisionBody.updatedFindingIds).toEqual([blockingFinding.id]);
    expect(decisionBody.decision.authority).toBe('human_owner');
    expect('signature' in decisionBody.decision).toBe(false);

    const approveAfterWaiverRes = await app.request(`/api/native-hosts/swarm/reviews/${review.id}/verdict`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ verdict: 'approved' }),
    });
    expect(approveAfterWaiverRes.status).toBe(200);
    expect(((await approveAfterWaiverRes.json()) as { review: { verdict: string } }).review.verdict).toBe('approved');

    // --- 5. Advisory Findings, Unsafe Path Rejection, Issue Routing, Agent Routing, and Fixed Transition ---
    const unsafeAnnRes = await app.request('/api/native-hosts/swarm/annotations', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'alpha',
        repositoryKey: 'alpha',
        revisionRef: alphaHeadRev,
        filePath: '../.env',
        side: 'after',
        startLine: 1,
        endLine: 1,
        body: 'Must never be accepted',
      }),
    });
    expect(unsafeAnnRes.status).toBe(403);

    const safeAnnRes = await app.request('/api/native-hosts/swarm/annotations', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'alpha',
        repositoryKey: 'alpha',
        revisionRef: alphaHeadRev,
        filePath: 'server/orchestration/v2/routes.ts',
        side: 'after',
        startLine: 10,
        endLine: 14,
        body: 'Consider extracting helper for clarity',
        reviewId: review.id,
      }),
    });
    expect(safeAnnRes.status).toBe(200);
    const { annotation } = (await safeAnnRes.json()) as { annotation: { id: string } };

    const advisoryFindingRes = await app.request('/api/native-hosts/swarm/findings', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        reviewId: review.id,
        severity: 'advisory',
        criterionRef: 'AC-2: Clean decomposition',
        summary: 'Extract payload formatter helper',
        evidence: 'Repeated formatting in two places',
      }),
    });
    expect(advisoryFindingRes.status).toBe(200);
    const { finding: advisoryFinding } = (await advisoryFindingRes.json()) as { finding: { id: string } };

    // Route advisory finding to agent (wake defaults to false -> 0 new managed.send calls).
    const routeAgentRes = await app.request(`/api/native-hosts/swarm/findings/${advisoryFinding.id}/route-agent`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: canonicalManagedAgentId('sess-claude-1'),
        annotationId: annotation.id,
      }),
    });
    expect(routeAgentRes.status).toBe(200);
    const routeAgentBody = (await routeAgentRes.json()) as {
      routeResult: { routed: boolean; targetKind: string; targetRef: string };
      annotation?: { status: string };
      wakeOutcome?: unknown;
    };
    expect(routeAgentBody.routeResult.routed).toBe(true);
    expect(routeAgentBody.routeResult.targetKind).toBe('agent_mailbox');
    expect(routeAgentBody.annotation?.status).toBe('routed_agent');
    expect(routeAgentBody.wakeOutcome).toBeUndefined();
    expect(h.managedSend).toHaveBeenCalledTimes(1);

    // Route advisory finding to real backlog issue -> finding transitions to spawned_issue.
    const routeIssueRes = await app.request(`/api/native-hosts/swarm/findings/${advisoryFinding.id}/route-issue`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ title: 'Refactor swarm formatter helper' }),
    });
    expect(routeIssueRes.status).toBe(200);
    const routeIssueBody = (await routeIssueRes.json()) as {
      routeResult: { routed: boolean; targetKind: string; targetRef: string; standIn: boolean };
      finding: { status: string };
    };
    expect(routeIssueBody.routeResult).toEqual({
      routed: true,
      targetKind: 'backlog_issue',
      targetRef: 'ALP-1',
      standIn: false,
    });
    expect(routeIssueBody.finding.status).toBe('spawned_issue');
    expect(h.createdIssues).toHaveLength(1);

    // File another finding and mark it fixed via PATCH /findings/:id/status.
    const fixableFindingRes = await app.request('/api/native-hosts/swarm/findings', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        reviewId: review.id,
        severity: 'advisory',
        criterionRef: 'AC-3: Typo check',
        summary: 'Fix comment typo',
        evidence: 'Line 42 has typo',
      }),
    });
    const { finding: fixableFinding } = (await fixableFindingRes.json()) as { finding: { id: string } };
    const markFixedRes = await app.request(`/api/native-hosts/swarm/findings/${fixableFinding.id}/status`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'fixed' }),
    });
    expect(markFixedRes.status).toBe(200);
    expect(((await markFixedRes.json()) as { finding: { status: string } }).finding.status).toBe('fixed');

    // --- 6. Quarantine Clear ---
    const badReasonClear = await app.request('/api/native-hosts/swarm/runtime-host/quarantine/clear', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ scope: 'session:stuck-1', reason: 'ok' }),
    });
    expect(badReasonClear.status).toBe(400);

    const clearRes = await app.request('/api/native-hosts/swarm/runtime-host/quarantine/clear', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ scope: 'session:stuck-1', reason: 'Verified child process exited cleanly' }),
    });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({
      cleared: true,
      scope: 'session:stuck-1',
      remaining: [],
    });

    // --- 7. GET /state Sanitization & Non-Authoritative SQLite Check ---
    const stateRes = await app.request('/api/native-hosts/swarm/state');
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as SwarmStateResponse;
    const serialized = JSON.stringify(state);

    expect(state.authoritativeStore).toBe('legacy-json');
    expect(state.orchestrationEnabled).toBe(true);
    expect(state.worktreePoolEnabled).toBe(true);
    expect(state.runtimeHostEnabled).toBe(true);
    expect(state.issuesEnabled).toBe(true);
    expect(state.agents.some((a) => a.agentId === OWNER_REVIEW_AGENT_ID)).toBe(true);
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]!.tasks).toHaveLength(2);
    expect(state.mailbox.length).toBeGreaterThanOrEqual(3);
    expect(state.reviews).toHaveLength(1);
    expect(state.reviews[0]!.findings).toHaveLength(3);
    expect(state.decisions).toHaveLength(1);
    expect(state.quarantinedScopes).toEqual([]);

    // Zero leakage invariants.
    expect(serialized).not.toContain(APPROVAL_TOKEN);
    expect(serialized).not.toContain('approvalToken');
    expect(serialized).not.toContain('ownerCredential');
    expect(serialized).not.toContain('payloadJson');
    expect(serialized).not.toContain('"signature"');
    expect(serialized).not.toContain('cursor');
    expect(serialized).not.toContain('sk-ant-secret');

    // A2 downgrade marker: legacy-json remains authoritative for legacy stores while SQLite-only swarm writes flip ignoredByOlder to false.
    const marker = readLatticeSchemaMarker(h.dir);
    expect(h.owner.authoritativeStore).toBe('legacy-json');
    expect(marker?.ignoredByOlder).toBe(false);
    expect(marker?.sqliteOnlyFeatures).toContain('orchestration_v2');
  });

  it('rejects unsafe fileRange path on findings, dispatches wake on route-agent when wake=true, and redacts error text', async () => {
    const h = await createTempHarness();
    const app = mountSwarmApp(h, { enabled: true });

    const reviewRes = await app.request('/api/native-hosts/swarm/reviews', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'alpha',
        reviewerAgentId: OWNER_REVIEW_AGENT_ID,
        targetRef: 'commit-1234567',
      }),
    });
    expect(reviewRes.status).toBe(200);
    const { review } = (await reviewRes.json()) as { review: { id: string } };

    // Unsafe fileRange path refused with 403.
    const unsafeFindingRes = await app.request('/api/native-hosts/swarm/findings', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        reviewId: review.id,
        severity: 'advisory',
        criterionRef: 'AC-sec',
        summary: 'Attempt traversal',
        evidence: 'n/a',
        fileRange: { path: '../.env', startLine: 1, endLine: 2 },
      }),
    });
    expect(unsafeFindingRes.status).toBe(403);

    // Valid finding routed with wake: true triggers managed.send.
    const findingRes = await app.request('/api/native-hosts/swarm/findings', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        reviewId: review.id,
        severity: 'advisory',
        criterionRef: 'AC-wake',
        summary: 'Notify builder immediately',
        evidence: 'Saw mismatch in log',
      }),
    });
    const { finding } = (await findingRes.json()) as { finding: { id: string } };

    const routeWakeRes = await app.request(`/api/native-hosts/swarm/findings/${finding.id}/route-agent`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: canonicalManagedAgentId('sess-claude-1'),
        wake: true,
      }),
    });
    expect(routeWakeRes.status).toBe(200);
    const routeWakeBody = (await routeWakeRes.json()) as { wakeOutcome?: { outcome: string } };
    expect(routeWakeBody.wakeOutcome?.outcome).toBe('delivered');
    expect(h.managedSend).toHaveBeenCalledTimes(1);

    // Malformed JSON and missing resource return clean sanitized errors without leaking approval token.
    const badJsonRes = await app.request('/api/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: '{invalid-json',
    });
    expect(badJsonRes.status).toBe(400);
    const badJsonText = await badJsonRes.text();
    expect(badJsonText).not.toContain(APPROVAL_TOKEN);

    const missingRunRes = await app.request('/api/native-hosts/swarm/runs/run_does_not_exist', {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'running' }),
    });
    expect(missingRunRes.status).toBe(404);
  });

  it('Fix 1, Fix 4 & Fix 5: wake delivers the exact sent message with swarm origin, GET /swarm/state never writes, and interrupted wakes never deadlock later wakes', async () => {
    const h = await createTempHarness();
    const app = mountSwarmApp(h, { enabled: true });

    // --- Fix 5a: GET /swarm/state is strictly read-only (inserts zero rows into agents / wake_capabilities) ---
    const agentsBefore = (h.facade.db.rawDb.prepare('SELECT COUNT(*) AS cnt FROM agents').get() as { cnt: number }).cnt;
    const capsBefore = (h.facade.db.rawDb.prepare('SELECT COUNT(*) AS cnt FROM wake_capabilities').get() as { cnt: number }).cnt;
    expect(agentsBefore).toBe(0);
    expect(capsBefore).toBe(0);

    const readOnlyStateRes = await app.request('/api/native-hosts/swarm/state');
    expect(readOnlyStateRes.status).toBe(200);
    const readOnlyState = (await readOnlyStateRes.json()) as SwarmStateResponse;
    expect(readOnlyState.agents.some((a) => a.managedSessionId === 'sess-claude-1')).toBe(true);

    const agentsAfter = (h.facade.db.rawDb.prepare('SELECT COUNT(*) AS cnt FROM agents').get() as { cnt: number }).cnt;
    const capsAfter = (h.facade.db.rawDb.prepare('SELECT COUNT(*) AS cnt FROM wake_capabilities').get() as { cnt: number }).cnt;
    expect(agentsAfter).toBe(0);
    expect(capsAfter).toBe(0);

    // --- Fix 1 + Fix 5b: wake: true after an earlier wake: false delivers the NEW message with messageOrigin: 'swarm' ---
    const queuedFirstRes = await app.request('/api/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: 'sess-claude-1',
        kind: 'peer_note',
        text: 'OLD_QUEUED_MESSAGE_DO_NOT_WAKE_FIRST',
        wake: false,
      }),
    });
    expect(queuedFirstRes.status).toBe(200);
    const queuedFirst = (await queuedFirstRes.json()) as { message: { id: string; status: string } };
    expect(queuedFirst.message.status).toBe('pending');
    expect(h.managedSend).toHaveBeenCalledTimes(0);

    const immediateSecondRes = await app.request('/api/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: 'sess-claude-1',
        kind: 'wake_notice',
        text: 'URGENT_SECOND_MESSAGE_DELIVER_THIS_ONE',
        wake: true,
      }),
    });
    expect(immediateSecondRes.status).toBe(200);
    const immediateSecond = (await immediateSecondRes.json()) as {
      message: { id: string; status: string };
      wakeOutcome?: { outcome: string };
    };
    expect(immediateSecond.wakeOutcome?.outcome).toBe('delivered');
    expect(immediateSecond.message.status).toBe('delivered');
    expect(h.managedSend).toHaveBeenCalledTimes(1);

    const [sentSessionId, sentInput, sentOpts] = h.managedSend.mock.calls[0] as [
      string,
      { idempotencyKey: string; text: string },
      { messageOrigin?: string },
    ];
    expect(sentSessionId).toBe('sess-claude-1');
    expect(sentInput.idempotencyKey).toBe(`swarm-mail:${immediateSecond.message.id}`);
    expect(sentInput.text).toContain('URGENT_SECOND_MESSAGE_DELIVER_THIS_ONE');
    expect(sentInput.text).not.toContain('OLD_QUEUED_MESSAGE_DO_NOT_WAKE_FIRST');
    expect(sentOpts?.messageOrigin).toBe('swarm');
    // Older wake: false message stays pending until explicitly pulled/acknowledged.
    expect(h.facade.mailbox.getMessage(queuedFirst.message.id)?.status).toBe('pending');

    // --- Fix 4: interrupted wake (stuck 'submitting' or 'uncertain') never blocks later wakes ---
    const stuckEnqueued = h.facade.mailbox.send({
      recipientAgentId: canonicalManagedAgentId('sess-claude-1'),
      senderKind: 'human',
      senderId: 'owner',
      kind: 'peer_note',
      payload: { text: 'INTERRUPTED_WAKE_BEFORE_RESTART', summary: 'INTERRUPTED_WAKE_BEFORE_RESTART' },
    });
    // Simulate a crash while the outbox item was mid-submitting with a future lease.
    h.facade.db.rawDb
      .prepare("UPDATE outbox SET state = 'submitting', lease_owner = 'crashed-pid', lease_until = '2099-01-01T00:00:00.000Z' WHERE operation_id = ?")
      .run(stuckEnqueued.outboxItem.operationId);

    // Startup reconciliation moves it to 'uncertain' without auto-replaying it.
    const reconciled = h.facade.mailbox.reconcileInterruptedWakesOnStartup();
    expect(reconciled.map((r) => r.operationId)).toEqual([stuckEnqueued.outboxItem.operationId]);
    expect(h.facade.outbox.getByOperationId(stuckEnqueued.outboxItem.operationId)?.state).toBe('uncertain');
    expect(h.managedSend).toHaveBeenCalledTimes(1);

    // A later wake for the SAME agent succeeds instead of deadlocking behind 'uncertain'.
    const afterCrashRes = await app.request('/api/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: 'sess-claude-1',
        kind: 'question',
        text: 'FRESH_WAKE_AFTER_INTERRUPTED_ONE',
        wake: true,
      }),
    });
    expect(afterCrashRes.status).toBe(200);
    const afterCrash = (await afterCrashRes.json()) as {
      message: { id: string; status: string };
      wakeOutcome?: { outcome: string };
    };
    expect(afterCrash.wakeOutcome?.outcome).toBe('delivered');
    expect(afterCrash.message.status).toBe('delivered');
    expect(h.managedSend).toHaveBeenCalledTimes(2);
    const [, afterCrashInput] = h.managedSend.mock.calls[1] as [string, { idempotencyKey: string; text: string }];
    expect(afterCrashInput.text).toContain('FRESH_WAKE_AFTER_INTERRUPTED_ONE');

    // Marking the interrupted message seen clears its 'uncertain' outbox row cleanly.
    const ackRes = await app.request('/api/native-hosts/swarm/mailbox/ack', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        recipientAgentId: 'sess-claude-1',
        messageIds: [stuckEnqueued.message.id],
      }),
    });
    expect(ackRes.status).toBe(200);
    expect(h.facade.outbox.getByOperationId(stuckEnqueued.outboxItem.operationId)?.state).toBe('cancelled');
  });

  it('forwards R11a/R11c RunGrant fields on POST /runs and honors reconciled Stage 5 annotation HTTP contracts', async () => {
    const h = await createTempHarness();
    const alphaRoot = path.join(h.dir, 'alpha-repo');
    const prevContent = 'const a = 1;\nexport const target = 42;\n';
    const alphaHeadRev = initDisposableGitRepo(alphaRoot, {
      'src/demo.ts': prevContent,
    });
    const codexWt = path.join(alphaRoot, 'wt-codex-2');
    fs.mkdirSync(codexWt, { recursive: true });
    const canonicalAlphaRoot = fs.realpathSync.native(alphaRoot);
    const canonicalCodexWt = fs.realpathSync.native(codexWt);
    h.projects[0] = { id: 'alpha', name: 'Alpha Workspace', rootPath: canonicalAlphaRoot };
    h.sessions[0] = { ...h.sessions[0]!, cwd: canonicalAlphaRoot };
    h.sessions[1] = { ...h.sessions[1]!, projectId: 'alpha', cwd: canonicalCodexWt };
    const app = mountSwarmApp(h, { enabled: true });

    // --- 1. Wave 2 R11a/R11c RunGrant pass-through ---
    const futureExpiry = new Date(Date.now() + 3_600_000).toISOString();
    const createRunRes = await app.request('/api/native-hosts/swarm/runs', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        title: 'R11a/R11c Grant Pass-Through Run',
        projectId: 'alpha',
        coordinatorAgentId: 'sess-claude-1',
        initialStatus: 'pending',
        grant: {
          maxDispatches: 8,
          expiresAt: futureExpiry,
          attachAgentIds: ['sess-codex-2'],
          attachWorktreePaths: { 'sess-codex-2': canonicalCodexWt },
          allowScopedWorkers: true,
          allowedTools: ['check_updates', 'ack_updates'],
          allowedRepos: ['alpha', canonicalAlphaRoot],
        },
      }),
    });
    expect(createRunRes.status).toBe(200);
    const { run } = (await createRunRes.json()) as { run: { id: string } };
    const storedGrant = h.facade.getRunGrant(run.id);
    expect(storedGrant).toMatchObject({
      maxDispatches: 8,
      expiresAt: futureExpiry,
      attachAgentIds: [canonicalManagedAgentId('sess-codex-2')],
      attachWorktreePaths: { 'sess-codex-2': canonicalCodexWt },
      allowScopedWorkers: true,
      allowedTools: ['check_updates', 'ack_updates'],
      allowedRepos: ['alpha', canonicalAlphaRoot],
    });

    // --- 2. Stage 5 cross-seam annotation contract round-trip ---
    const prevSnapshotSha = createHash('sha256').update(prevContent, 'utf8').digest('hex');
    const createAnnRes = await app.request('/api/native-hosts/swarm/annotations', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'alpha',
        repositoryKey: 'repo:alpha',
        revisionRef: alphaHeadRev,
        filePath: 'src/demo.ts',
        side: 'after',
        startLine: 2,
        endLine: 2,
        body: 'Verify shifted line anchor.',
        snapshotSha: prevSnapshotSha,
        lineAnchorContent: 'export const target = 42;',
      }),
    });
    expect(createAnnRes.status).toBe(200);
    const { annotation: created } = (await createAnnRes.json()) as {
      annotation: { id: string; status: string; lineAnchorSha?: string };
    };
    expect(created.status).toBe('open');
    expect(created.lineAnchorSha).toMatch(/^[0-9a-f]{64}$/);

    const listRes = await app.request('/api/native-hosts/swarm/annotations?projectId=alpha&repositoryKey=repo%3Aalpha&filePath=src%2Fdemo.ts&status=open&limit=50');
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { annotations: Array<{ id: string }>; total: number };
    expect(listed.total).toBe(1);
    expect(listed.annotations[0]?.id).toBe(created.id);

    const resolveRes = await app.request(`/api/native-hosts/swarm/annotations/${created.id}/resolve`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({}),
    });
    expect(resolveRes.status).toBe(200);
    expect(((await resolveRes.json()) as { annotation: { status: string } }).annotation.status).toBe('resolved');

    const reopenRes = await app.request(`/api/native-hosts/swarm/annotations/${created.id}/reopen`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({}),
    });
    expect(reopenRes.status).toBe(200);
    expect(((await reopenRes.json()) as { annotation: { status: string } }).annotation.status).toBe('open');

    const nextContent = 'const a = 1;\nconst inserted = true;\nexport const target = 42;\n';
    fs.writeFileSync(path.join(canonicalAlphaRoot, 'src', 'demo.ts'), nextContent, 'utf8');
    const gitBin = gitExecutable();
    if (!gitBin) throw new Error('git executable not found on PATH');
    execFileSync(gitBin, ['-c', 'core.autocrlf=false', 'add', 'src/demo.ts'], {
      cwd: canonicalAlphaRoot,
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
    });
    execFileSync(gitBin, ['-c', 'core.autocrlf=false', 'commit', '-m', 'shift target line'], {
      cwd: canonicalAlphaRoot,
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
    });
    const nextAlphaRev = execFileSync(gitBin, ['rev-parse', 'HEAD'], {
      cwd: canonicalAlphaRoot,
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
    }).trim();

    // BC-5: explicit owner provenance activation via dedicated endpoint (reconcile refuses allowV7Migration).
    const activateRes = await app.request('/api/native-hosts/swarm/annotations/activate-provenance', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({}),
    });
    expect(activateRes.status).toBe(200);

    const reconcileRes = await app.request('/api/native-hosts/swarm/annotations/reconcile', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({
        projectId: 'alpha',
        repositoryKey: 'repo:alpha',
        previousRevisionRef: alphaHeadRev,
        nextRevisionRef: nextAlphaRev,
        filePath: 'src/demo.ts',
        side: 'after',
        previousContent: prevContent,
        previousSnapshotSha: prevSnapshotSha,
        newContent: nextContent,
        reanchor: true,
      }),
    });
    expect(reconcileRes.status).toBe(200);
    const { result: rec } = (await reconcileRes.json()) as {
      result: {
        projectId: string;
        repositoryKey: string;
        evaluatedCount: number;
        unchangedCount: number;
        outdatedMovedCount: number;
        reanchoredCount?: number;
        items: Array<{
          annotationId: string;
          previousStatus: string;
          nextStatus: string;
          outcome: string;
          originalStartLine: number;
          originalEndLine: number;
          suggestedStartLine?: number;
          suggestedEndLine?: number;
          reanchored?: boolean;
        }>;
      };
    };
    expect(rec.evaluatedCount).toBe(1);
    expect(rec.reanchoredCount).toBe(1);
    expect(rec.outdatedMovedCount).toBe(0);
    expect(rec.items[0]).toMatchObject({
      annotationId: created.id,
      previousStatus: 'open',
      nextStatus: 'open',
      outcome: 'lines_shifted',
      originalStartLine: 2,
      originalEndLine: 2,
      suggestedStartLine: 3,
      suggestedEndLine: 3,
      reanchored: true,
    });

    const routeRes = await app.request(`/api/native-hosts/swarm/annotations/${created.id}/route-issue`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ title: 'Follow up on target anchor', severity: 'follow_up_task' }),
    });
    expect(routeRes.status).toBe(200);
    const routed = (await routeRes.json()) as {
      routeResult: { routed: boolean; targetKind: string; targetRef: string; standIn?: boolean };
      finding: { id: string };
      annotation: { id: string; status: string; routedTarget?: string; provenance?: { originRevisionRef: string; originStartLine: number; originEndLine: number } };
    };
    expect(routed.routeResult).toMatchObject({ routed: true, targetKind: 'backlog_issue' });
    expect(routed.routeResult.targetRef).toBeTruthy();
    expect(routed.annotation.status).toBe('routed_issue');
    expect(routed.annotation.routedTarget).toBe(routed.routeResult.targetRef);
    expect(routed.annotation.provenance).toMatchObject({
      originRevisionRef: alphaHeadRev,
      originStartLine: 2,
      originEndLine: 2,
    });
  });

  it('R3-1 RED->GREEN: createManagedWakeDispatchAdapter re-evaluates live clock provider freshly inside managed.send onlyIf across grant expiry', async () => {
    const h = await createTempHarness();
    let clockMs = Date.UTC(2026, 11, 8, 12, 0, 0);
    const expiresAtMs = clockMs + 30_000;
    const seenNowMs: number[] = [];

    const session: ManagedSessionLike = {
      id: 'sess-wake-clock',
      title: 'Clock Wake Lead',
      provider: 'codex',
      projectId: 'alpha',
      cwd: h.repoRoot,
    };
    const agentId = toPersistentAgentId(session.id);
    syncManagedAgentsToRegistry({
      db: h.facade.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: [session],
      now: () => new Date(clockMs),
    });

    const adapter = createManagedWakeDispatchAdapter({
      getManaged: () => ({
        list: () => [session],
        send: async (_id, _input, opts) => {
          // Advance clock past expiresAt while queued BEFORE onlyIf executes!
          clockMs = expiresAtMs + 5_000;
          const refusal = opts?.onlyIf?.();
          if (refusal) {
            throw coded(refusal, 'CONFLICT');
          }
          return { id: 'act_wake_should_never_run', delivery: 'acknowledged' };
        },
      }),
      getWakeNegotiator: () => h.facade.wakeNegotiator,
      now: () => new Date(clockMs),
      validateRunGrant: (info) => {
        if (info.nowMs !== undefined) seenNowMs.push(info.nowMs);
        if ((info.nowMs ?? clockMs) >= expiresAtMs) {
          return 'Run grant expired during wake admission.';
        }
        return undefined;
      },
    });

    const result = await adapter.dispatch({
      message: {
        id: 'mail_r31_clock',
        recipientAgentId: agentId,
        senderKind: 'worker',
        senderId: 'agent_worker_1',
        runId: 'run_r31_clock',
        kind: 'worker_done',
        status: 'pending',
        payloadJson: JSON.stringify({ summary: 'Done' }),
        createdAt: new Date(clockMs).toISOString(),
      },
      capability: {
        agentId,
        mode: 'native_managed',
        metadata: { managedSessionId: session.id },
        updatedAt: new Date(clockMs).toISOString(),
      },
    });

    expect(result.outcome).toBe('failed');
    expect(result.detail).toMatch(/expired/i);
    expect(seenNowMs).toEqual([Date.UTC(2026, 11, 8, 12, 0, 0), expiresAtMs + 5_000]);
  });
});
