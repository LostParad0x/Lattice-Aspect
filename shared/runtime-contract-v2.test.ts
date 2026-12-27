import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALLOWED_BACKENDS,
  AgentContextIsolationEnvelopeSchema,
  AllowedBackendSchema,
  ArtifactRecordSchema,
  ComputeAllocationRecordSchema,
  ConversationMessageSchema,
  ConversationSchema,
  ConversationThreadSchema,
  DispatchRecordV2Schema,
  DomainEventRecordSchema,
  ExecutionHostCapabilitiesSchema,
  ExecutionHostRecordSchema,
  ExecutionSessionSchema,
  HISTORICAL_IMPORTED_BACKENDS,
  HistoricalImportedBackendSchema,
  HumanUserSchema,
  MailboxMessageSchema,
  OrchestrationRunSchema,
  OutboxStateSchema,
  PermissionGrantSchema,
  PersistentAgentSchema,
  ProjectDecisionSchema,
  ProjectRecordSchema,
  ProviderAccountRecordSchema,
  ProviderSessionRecordSchema,
  RUNTIME_CONTRACT_V2_ENTITY_SCHEMAS,
  RUNTIME_CONTRACT_V2_VERSION,
  RepositoryRecordSchema,
  ReviewFindingSchema,
  ReviewRecordSchema,
  SubmitOperationRequestSchema,
  TaskRecordSchema,
  TeamRecordSchema,
  TemporaryWorkerRecordSchema,
  TransactionalOutboxItemSchema,
  TurnReservationSchema,
  WakeCapabilitySchema,
  WorkspaceRecordSchema,
  WorktreeRecordSchema,
  assertAllowedBackend,
  isAllowedBackend,
} from './runtime-contract-v2.js';
import {
  LATTICE_MIN_READER,
  LATTICE_SCHEMA_VERSION,
  LATTICE_STORE,
  latticeSchemaMarker,
  latticeSchemaMarkerPath,
  latticeSchemaTooNew,
  markSqliteOnlyFeatureWritten,
  readLatticeSchemaMarker,
  writeLatticeSchemaMarker,
} from '../server/db/data-schema.js';

interface BuildIdentityApi {
  dataSchemasOf: (tree: string) => Record<string, { reads: number }>;
  readSchemaStates: (dataDir: string) => Array<{ store: string; version?: number; minReader?: number; ignoredByOlder?: boolean; sqliteOnlyFeatures?: string[]; problem?: string }>;
  rollbackCompat: (
    states: Array<{ store: string; version?: number; minReader?: number; ignoredByOlder?: boolean; sqliteOnlyFeatures?: string[]; problem?: string }>,
    target: { dataSchemas?: Record<string, { reads: number }> } | undefined,
  ) => { ok: boolean; problems: string[]; fine: string[] };
}

const TS = '2026-12-02T12:00:00.000Z';
const SHA = 'a'.repeat(64);

const basePolicy = {
  requested: 'workspace' as const,
  version: '7',
  runtime: { sandbox: 'workspace-write' },
  enforcement: ['worktree-fence'],
  limitations: [],
  observedAt: TS,
  verified: 'documented' as const,
};

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-contract-v2-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function loadBuildIdentity(): Promise<BuildIdentityApi> {
  const url = new URL('../scripts/build-identity.mjs', import.meta.url).href;
  return (await import(/* @vite-ignore */ url)) as BuildIdentityApi;
}

describe('runtime-contract-v2', () => {
  it('defines all 24 domain entities and validates valid records across every entity schema', () => {
    expect(RUNTIME_CONTRACT_V2_VERSION).toBe(1);
    expect(Object.keys(RUNTIME_CONTRACT_V2_ENTITY_SCHEMAS)).toHaveLength(24);

    const fixtures = {
      HumanUser: {
        schema: HumanUserSchema,
        value: { id: 'person_owner', displayName: 'Owner', kind: 'owner', createdAt: TS, updatedAt: TS },
      },
      PersistentAgent: {
        schema: PersistentAgentSchema,
        value: {
          id: 'agent_alpha',
          handle: 'alpha',
          displayName: 'Alpha',
          hue: 210,
          persona: 'Architecture specialist',
          roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
          trustTier: 'standard',
          preferredProvider: 'claude',
          preferredAccountId: 'acct_main',
          preferredHostId: 'host_local',
          status: 'active',
          configVersion: 1,
          createdAt: TS,
          updatedAt: TS,
        },
      },
      Team: {
        schema: TeamRecordSchema,
        value: { id: 'team_core', projectId: 'proj_main', name: 'Core Team', memberAgentIds: ['agent_alpha'], coordinatorAgentId: 'agent_alpha', createdAt: TS, updatedAt: TS },
      },
      Project: {
        schema: ProjectRecordSchema,
        value: { id: 'proj_main', name: 'Lattice Runtime', rootPath: 'C:/repo/lattice', status: 'active', createdAt: TS, updatedAt: TS },
      },
      Repository: {
        schema: RepositoryRecordSchema,
        value: { id: 'repo_main', projectId: 'proj_main', hostId: 'host_local', rootPath: 'C:/repo/lattice', defaultBranch: 'main', vcs: 'git', createdAt: TS, updatedAt: TS },
      },
      ExecutionHost: {
        schema: ExecutionHostRecordSchema,
        value: {
          id: 'host_local',
          name: 'Local Windows Host',
          transport: 'local_pipe',
          endpoint: '\\\\.\\pipe\\lattice-host-1',
          status: 'online',
          capabilities: {
            protocolVersion: 1,
            platform: 'win32',
            providers: [...ALLOWED_BACKENDS],
            supportsWorktrees: true,
            supportsJobCustody: true,
            allowedRoots: ['C:/repo/lattice'],
          },
          lastSeenAt: TS,
          createdAt: TS,
          updatedAt: TS,
        },
      },
      ProviderAccount: {
        schema: ProviderAccountRecordSchema,
        value: { id: 'acct_main', provider: 'codex', label: 'Primary Subscription', accountKey: 'acct-key-1', authOrigin: 'subscription', status: 'ready', createdAt: TS, updatedAt: TS },
      },
      Conversation: {
        schema: ConversationSchema,
        value: {
          id: 'conv_room1',
          projectId: 'proj_main',
          teamId: 'team_core',
          kind: 'room',
          title: 'Design Room',
          participantAgentIds: ['agent_alpha'],
          openFloor: true,
          revision: 3,
          stoppedThroughSeq: 1,
          lastSeq: 4,
          createdAt: TS,
          updatedAt: TS,
        },
      },
      ConversationThread: {
        schema: ConversationThreadSchema,
        value: { id: 'thread_1', conversationId: 'conv_room1', parentMessageSeq: 2, title: 'Schema Thread', status: 'open', createdAt: TS, updatedAt: TS },
      },
      Task: {
        schema: TaskRecordSchema,
        value: {
          id: 'task_wp1',
          runId: 'run_1',
          projectId: 'proj_main',
          assignedAgentId: 'agent_alpha',
          title: 'Define v2 schema',
          description: 'Create canonical schemas',
          dependsOnTaskIds: [],
          acceptanceCriteria: ['All 24 entities validate'],
          status: 'in_progress',
          createdAt: TS,
          updatedAt: TS,
        },
      },
      OrchestrationRun: {
        schema: OrchestrationRunSchema,
        value: { id: 'run_1', projectId: 'proj_main', conversationId: 'conv_room1', coordinatorAgentId: 'agent_alpha', title: 'WP1 Wave', status: 'running', createdAt: TS, updatedAt: TS },
      },
      Dispatch: {
        schema: DispatchRecordV2Schema,
        value: {
          id: 'disp_1',
          runId: 'run_1',
          taskId: 'task_wp1',
          agentId: 'agent_alpha',
          executionSessionId: 'exec_1',
          operationId: 'op_1',
          attempt: 1,
          resultState: 'succeeded',
          executionState: 'execution_ended',
          resourceState: 'resources_released',
          summary: 'Completed schema draft',
          createdAt: TS,
          updatedAt: TS,
        },
      },
      TemporaryWorker: {
        schema: TemporaryWorkerRecordSchema,
        value: {
          id: 'worker_1',
          parentDispatchId: 'disp_1',
          executionSessionId: 'exec_1',
          hostId: 'host_local',
          worktreeId: 'wt_1',
          purpose: 'Run focused verification',
          ttlSeconds: 300,
          state: 'completed',
          createdAt: TS,
          expiresAt: TS,
          endedAt: TS,
        },
      },
      Review: {
        schema: ReviewRecordSchema,
        value: {
          id: 'rev_1',
          projectId: 'proj_main',
          taskId: 'task_wp1',
          reviewerAgentId: 'agent_alpha',
          targetRef: 'refs/heads/wp1',
          snapshotSha: SHA,
          artifactIds: ['art_1'],
          acceptanceCriteriaSnapshot: ['Zero cursor backend references'],
          verdict: 'approved',
          createdAt: TS,
          updatedAt: TS,
        },
      },
      ReviewFinding: {
        schema: ReviewFindingSchema,
        value: {
          id: 'find_1',
          reviewId: 'rev_1',
          severity: 'blocking_defect',
          criterionRef: 'AC-1',
          summary: 'Missing validation guard',
          evidence: 'Observed schema accept case',
          fileRange: { path: 'shared/runtime-contract-v2.ts', startLine: 10, endLine: 25 },
          status: 'fixed',
          createdAt: TS,
          updatedAt: TS,
        },
      },
      Decision: {
        schema: ProjectDecisionSchema,
        value: {
          id: 'dec_1',
          projectId: 'proj_main',
          scope: 'task',
          targetIds: ['task_wp1'],
          revisionRef: '502c56bb',
          decisionText: 'Accept advisory note',
          acceptedRisks: ['Minor latency variance'],
          waivedFindingIds: ['find_1'],
          reopenConditions: ['Regression above 50ms'],
          authorId: 'person_owner',
          authority: 'human_owner',
          createdAt: TS,
        },
      },
      Artifact: {
        schema: ArtifactRecordSchema,
        value: {
          id: 'art_1',
          projectId: 'proj_main',
          runId: 'run_1',
          taskId: 'task_wp1',
          producerSessionId: 'exec_1',
          kind: 'diff_snapshot',
          sha256: SHA,
          sizeBytes: 2048,
          mediaType: 'text/plain',
          relativePath: 'artifacts/diff-1.patch',
          createdAt: TS,
        },
      },
      Event: {
        schema: DomainEventRecordSchema,
        value: { id: 'evt_1', streamKey: 'conv:conv_room1', seq: 1, eventType: 'message.posted', actorKind: 'human', actorId: 'person_owner', operationId: 'op_1', payloadJson: '{}', createdAt: TS },
      },
      Permission: {
        schema: PermissionGrantSchema,
        value: {
          id: 'perm_1',
          agentId: 'agent_alpha',
          projectId: 'proj_main',
          grantScope: 'worktree_write',
          resourcePattern: 'C:/repo/lattice/wt_1/**',
          authority: 'human_owner',
          fencingEpoch: 1,
          createdAt: TS,
        },
      },
      ExecutionSession: {
        schema: ExecutionSessionSchema,
        value: {
          id: 'exec_1',
          agentId: 'agent_alpha',
          projectId: 'proj_main',
          hostId: 'host_local',
          worktreeId: 'wt_1',
          cwd: 'C:/repo/lattice/wt_1',
          provider: 'claude',
          providerSessionId: 'provider-sess-1',
          mode: 'structured_turn',
          access: 'write',
          fencingEpoch: 1,
          custodyState: 'owned',
          state: 'running',
          budgetCapUsd: 2.5,
          agentConfigVersion: 1,
          conversationId: 'conv_room1',
          threadId: 'thread_1',
          contextScopeHash: SHA,
          createdAt: TS,
          updatedAt: TS,
        },
      },
      Workspace: {
        schema: WorkspaceRecordSchema,
        value: { id: 'ws_1', projectId: 'proj_main', title: 'Review Layout', arrangementKey: 'split-review', permissionAuthority: false, createdAt: TS, updatedAt: TS },
      },
      Worktree: {
        schema: WorktreeRecordSchema,
        value: {
          id: 'wt_1',
          repositoryId: 'repo_main',
          hostId: 'host_local',
          path: 'C:/repo/lattice-wt-1',
          branch: 'feat/wp1',
          baseCommitSha: '502c56bb',
          poolState: 'claimed',
          writerSessionId: 'exec_1',
          createdAt: TS,
          updatedAt: TS,
        },
      },
      ProviderSession: {
        schema: ProviderSessionRecordSchema,
        value: { provider: 'antigravity', providerSessionId: 'agy-conv-1', agentId: 'agent_alpha', executionSessionId: 'exec_1', resumable: true, rotationReason: 'initial', createdAt: TS },
      },
      ComputeAllocation: {
        schema: ComputeAllocationRecordSchema,
        value: {
          id: 'alloc_1',
          projectId: 'proj_main',
          requestedBySessionId: 'exec_1',
          driverId: 'local-container',
          ownerApprovalId: 'approval-1',
          ttlSeconds: 600,
          budgetCapUsd: 5,
          state: 'ready',
          ambientCredentialsMounted: false,
          createdAt: TS,
          expiresAt: TS,
          updatedAt: TS,
        },
      },
    };

    expect(Object.keys(fixtures).sort()).toEqual(Object.keys(RUNTIME_CONTRACT_V2_ENTITY_SCHEMAS).sort());
    for (const [name, entry] of Object.entries(fixtures)) {
      expect(entry.schema.safeParse(entry.value).success, `Expected ${name} fixture to validate`).toBe(true);
    }

    expect(
      WorkspaceRecordSchema.safeParse({
        id: 'ws_bad',
        title: 'Escalation',
        arrangementKey: 'main',
        permissionAuthority: true,
        createdAt: TS,
        updatedAt: TS,
      }).success,
    ).toBe(false);
    expect(PersistentAgentSchema.safeParse({ ...fixtures.PersistentAgent.value, id: 'not_agent_prefixed' }).success).toBe(false);
    expect(ExecutionSessionSchema.safeParse({ ...fixtures.ExecutionSession.value, id: 'agent_wrong_prefix' }).success).toBe(false);
  });

  it('strictly rejects cursor on every active schema and only allows cursor_removed for historical metadata', () => {
    expect(ALLOWED_BACKENDS).toEqual(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']);
    expect(HISTORICAL_IMPORTED_BACKENDS).toContain('cursor_removed');

    expect(AllowedBackendSchema.safeParse('cursor').success).toBe(false);
    expect(isAllowedBackend('cursor')).toBe(false);
    expect(isAllowedBackend('claude')).toBe(true);
    expect(() => assertAllowedBackend('cursor')).toThrow(/Unsupported or retired/);

    expect(HistoricalImportedBackendSchema.safeParse('cursor_removed').success).toBe(true);
    expect(HistoricalImportedBackendSchema.safeParse('cursor').success).toBe(false);

    expect(
      PersistentAgentSchema.safeParse({
        id: 'agent_c',
        handle: 'c',
        displayName: 'C',
        hue: 120,
        persona: 'p',
        roleDefaults: { role: 'review', policy: 'review', network: 'off' },
        trustTier: 'standard',
        preferredProvider: 'cursor',
        status: 'active',
        configVersion: 1,
        createdAt: TS,
        updatedAt: TS,
      }).success,
    ).toBe(false);

    expect(
      ExecutionSessionSchema.safeParse({
        id: 'exec_c',
        agentId: 'agent_c',
        hostId: 'host_1',
        cwd: 'C:/repo',
        provider: 'cursor',
        mode: 'structured_turn',
        access: 'read',
        fencingEpoch: 0,
        custodyState: 'idle',
        state: 'idle',
        agentConfigVersion: 1,
        contextScopeHash: SHA,
        createdAt: TS,
        updatedAt: TS,
      }).success,
    ).toBe(false);

    expect(
      ExecutionHostCapabilitiesSchema.safeParse({
        protocolVersion: 1,
        platform: 'win32',
        providers: ['claude', 'cursor'],
        supportsWorktrees: true,
        supportsJobCustody: true,
        allowedRoots: ['C:/repo'],
      }).success,
    ).toBe(false);

    expect(
      ProviderAccountRecordSchema.safeParse({
        id: 'acct_c',
        provider: 'cursor',
        label: 'Legacy',
        accountKey: 'k',
        authOrigin: 'subscription',
        status: 'disabled',
        createdAt: TS,
        updatedAt: TS,
      }).success,
    ).toBe(false);

    expect(
      ProviderSessionRecordSchema.safeParse({
        provider: 'cursor',
        providerSessionId: 'ps-1',
        agentId: 'agent_c',
        executionSessionId: 'exec_c',
        resumable: false,
        createdAt: TS,
      }).success,
    ).toBe(false);

    expect(
      SubmitOperationRequestSchema.safeParse({
        operationId: 'op_c',
        fencingEpoch: 1,
        agentId: 'agent_c',
        executionSessionId: 'exec_c',
        provider: 'cursor',
        worktreePath: 'C:/repo',
        promptEnvelope: { text: 'hello' },
        policy: basePolicy,
      }).success,
    ).toBe(false);
  });

  it('enforces 5-way context isolation, transactional outbox, wake capabilities, and conversation messaging schemas', () => {
    const validEnvelope = {
      agentIdentitySnapshot: {
        agentId: 'agent_alpha',
        handle: 'alpha',
        displayName: 'Alpha',
        configVersion: 2,
        personaHash: SHA,
        readOnlyDuringTurn: true as const,
      },
      vaultTrustScope: {
        projectId: 'proj_main',
        trustTier: 'standard' as const,
        readAllowed: true,
        directWriteAllowed: false,
        allowedNotesOrPaths: ['03 - Projects/Sample.md'],
        auditSessionId: 'exec_1',
      },
      conversationSlice: {
        conversationId: 'conv_room1',
        threadId: 'thread_1',
        lastIncludedSeq: 5,
        stoppedThroughSeq: 2,
        unseenFromSeq: 3,
        projectedMessageCount: 3,
        scopeFilterHash: SHA,
      },
      worktreeExecutionFence: {
        worktreeId: 'wt_1',
        cwd: 'C:/repo/wt1',
        access: 'write' as const,
        custodyFenceKey: 'fence:host_local:wt_1',
        writerLocked: true,
        hostId: 'host_local',
        fencingEpoch: 4,
      },
      providerSessionBinding: {
        provider: 'codex' as const,
        providerSessionId: 'codex-thread-9',
        executionSessionId: 'exec_1',
        turnQueueExclusive: true as const,
      },
    };

    expect(AgentContextIsolationEnvelopeSchema.safeParse(validEnvelope).success).toBe(true);
    expect(
      AgentContextIsolationEnvelopeSchema.safeParse({
        ...validEnvelope,
        vaultTrustScope: { ...validEnvelope.vaultTrustScope, directWriteAllowed: true },
      }).success,
    ).toBe(false);
    expect(
      AgentContextIsolationEnvelopeSchema.safeParse({
        ...validEnvelope,
        conversationSlice: { ...validEnvelope.conversationSlice, unseenFromSeq: 1, stoppedThroughSeq: 2 },
      }).success,
    ).toBe(false);
    expect(
      AgentContextIsolationEnvelopeSchema.safeParse({
        ...validEnvelope,
        worktreeExecutionFence: { ...validEnvelope.worktreeExecutionFence, writerLocked: false },
      }).success,
    ).toBe(false);
    expect(
      AgentContextIsolationEnvelopeSchema.safeParse({
        ...validEnvelope,
        providerSessionBinding: { ...validEnvelope.providerSessionBinding, provider: 'cursor' },
      }).success,
    ).toBe(false);

    expect(
      ConversationMessageSchema.safeParse({
        id: 'msg_1',
        conversationId: 'conv_room1',
        seq: 4,
        authorKind: 'human',
        authorId: 'person_owner',
        body: '@alpha please inspect',
        mentionedAgentIds: ['agent_alpha'],
        operationId: 'op_msg_4',
        createdAt: TS,
      }).success,
    ).toBe(true);

    expect(
      TurnReservationSchema.safeParse({
        id: 'res_1',
        conversationId: 'conv_room1',
        agentId: 'agent_alpha',
        operationId: 'op_msg_4',
        conversationRevision: 3,
        triggerSeq: 4,
        hopDepth: 1,
        seenChain: ['agent_alpha'],
        state: 'reserved',
        createdAt: TS,
        updatedAt: TS,
      }).success,
    ).toBe(true);

    expect(
      MailboxMessageSchema.safeParse({
        id: 'mail_1',
        recipientAgentId: 'agent_alpha',
        senderKind: 'worker',
        senderId: 'worker_1',
        runId: 'run_1',
        taskId: 'task_wp1',
        dispatchId: 'disp_1',
        kind: 'worker_done',
        payloadJson: '{"ok":true}',
        status: 'pending',
        createdAt: TS,
      }).success,
    ).toBe(true);

    expect(WakeCapabilitySchema.safeParse({ mode: 'notification_only', lastSeenAt: TS, maxBatchBytes: 65_536 }).success).toBe(true);
    expect(OutboxStateSchema.options).toEqual(['reserved', 'submitting', 'submitted', 'acknowledged', 'completed', 'failed', 'cancelled', 'uncertain']);
    expect(
      TransactionalOutboxItemSchema.safeParse({
        operationId: 'op_1',
        orderingScope: 'conv:conv_room1',
        fencingEpoch: 1,
        kind: 'provider_submit',
        state: 'uncertain',
        requiresConservativeReconciliation: true,
        leaseOwner: 'controller-1',
        leaseUntil: TS,
        attempts: 1,
        nextAttemptAt: TS,
        payloadJson: '{}',
        createdAt: TS,
        updatedAt: TS,
      }).success,
    ).toBe(true);
  });

  it('aligns shared/data-schemas.json with LATTICE_SCHEMA_VERSION and enforces rollback safety transitions', async () => {
    const identity = await loadBuildIdentity();
    const declared = JSON.parse(fs.readFileSync(path.resolve('shared', 'data-schemas.json'), 'utf8')) as {
      stores: Record<string, number>;
    };
    expect(declared.stores.lattice).toBe(LATTICE_SCHEMA_VERSION);
    expect(identity.dataSchemasOf(path.resolve('.')).lattice).toEqual({ reads: LATTICE_SCHEMA_VERSION });

    const dataDir = makeTmpDir();
    expect(readLatticeSchemaMarker(dataDir)).toBeUndefined();

    const initial = writeLatticeSchemaMarker(dataDir, latticeSchemaMarker(new Date('2026-12-02T00:00:00Z')));
    expect(fs.existsSync(latticeSchemaMarkerPath(dataDir))).toBe(true);
    expect(initial).toEqual({
      store: LATTICE_STORE,
      version: LATTICE_SCHEMA_VERSION,
      minReader: LATTICE_MIN_READER,
      ignoredByOlder: true,
      writtenAt: '2026-12-02T00:00:00.000Z',
    });
    expect(readLatticeSchemaMarker(dataDir)).toEqual(initial);

    const statesAdditive = identity.readSchemaStates(dataDir);
    expect(statesAdditive).toEqual([{ store: 'lattice', version: LATTICE_SCHEMA_VERSION, minReader: LATTICE_MIN_READER, ignoredByOlder: true }]);

    // Older build without `lattice` in its manifest is allowed while ignoredByOlder: true
    expect(identity.rollbackCompat(statesAdditive, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 } } }).ok).toBe(true);
    expect(identity.rollbackCompat(statesAdditive, undefined).ok).toBe(true);

    // Writing a SQLite-only feature flips ignoredByOlder to false and raises minReader to LATTICE_SCHEMA_VERSION
    // -> blocks rollback to BOTH older v1 builds (no lattice entry) AND older v2 builds (reads < LATTICE_SCHEMA_VERSION).
    const updated = markSqliteOnlyFeatureWritten(dataDir, 'persistent_agents_v2', new Date('2026-12-02T01:00:00Z'));
    markSqliteOnlyFeatureWritten(dataDir, 'persistent_agents_v2', new Date('2026-12-02T02:00:00Z'));
    expect(updated.ignoredByOlder).toBe(false);
    expect(updated.minReader).toBe(LATTICE_SCHEMA_VERSION);
    expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).toEqual(['persistent_agents_v2']);

    const statesExclusive = identity.readSchemaStates(dataDir);
    expect(statesExclusive).toEqual([
      {
        store: 'lattice',
        version: LATTICE_SCHEMA_VERSION,
        minReader: LATTICE_SCHEMA_VERSION,
        ignoredByOlder: false,
        sqliteOnlyFeatures: ['persistent_agents_v2'],
      },
    ]);
    expect(identity.rollbackCompat(statesExclusive, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 } } }).ok).toBe(false);
    expect(identity.rollbackCompat(statesExclusive, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: LATTICE_SCHEMA_VERSION - 1 } } }).ok).toBe(false);
    expect(identity.rollbackCompat(statesExclusive, undefined).ok).toBe(false);
    expect(identity.rollbackCompat(statesExclusive, { dataSchemas: identity.dataSchemasOf(path.resolve('.')) }).ok).toBe(true);

    // A future minReader rejects rollback to the current build
    const futureVer = LATTICE_SCHEMA_VERSION + 1;
    expect(identity.rollbackCompat([{ store: 'lattice', version: futureVer, minReader: futureVer, ignoredByOlder: false }], { dataSchemas: identity.dataSchemasOf(path.resolve('.')) }).ok).toBe(false);
    expect([latticeSchemaTooNew({ minReader: futureVer }), latticeSchemaTooNew(initial), latticeSchemaTooNew(undefined)]).toEqual([true, false, false]);
  });
});
