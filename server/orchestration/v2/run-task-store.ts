import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ConversationIdSchema,
  DispatchIdSchema,
  DispatchRecordV2Schema,
  ExecutionSessionIdSchema,
  OperationIdSchema,
  OrchestrationRunIdSchema,
  OrchestrationRunSchema,
  PersistentAgentIdSchema,
  ProjectIdSchema,
  TaskIdSchema,
  TaskRecordSchema,
  type DispatchRecordV2,
  type OrchestrationRunRecord,
  type TaskRecord,
  type TransactionalOutboxItem,
} from '../../../shared/runtime-contract-v2.js';
import { redactSecrets } from '../../agents/redact.js';
import type { LatticeDb } from '../../db/lattice-db.js';
import type { TransactionalOutbox } from '../../db/outbox.js';

export type RunTaskStoreErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_INPUT'
  | 'INVALID_TRANSITION'
  | 'CYCLE_DETECTED'
  | 'UNMET_DEPENDENCIES'
  | 'CONFLICT';

export class RunTaskStoreError extends Error {
  readonly code: RunTaskStoreErrorCode;

  constructor(code: RunTaskStoreErrorCode, message: string) {
    super(message);
    this.name = 'RunTaskStoreError';
    this.code = code;
  }
}

export type OrchestrationRunStatus = OrchestrationRunRecord['status'];
export type TaskStatus = TaskRecord['status'];
export type DispatchResultState = DispatchRecordV2['resultState'];
export type DispatchExecutionState = DispatchRecordV2['executionState'];
export type DispatchResourceState = DispatchRecordV2['resourceState'];

export interface CreateRunInput {
  readonly id?: string;
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly coordinatorAgentId?: string;
  readonly title: string;
  readonly initialStatus?: 'pending' | 'running';
  readonly nowMs?: number;
}

export interface CreateTaskInput {
  readonly id?: string;
  readonly runId: string;
  readonly projectId?: string;
  readonly assignedAgentId?: string;
  readonly title: string;
  readonly description: string;
  readonly dependsOnTaskIds?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly initialStatus?: 'pending';
  readonly nowMs?: number;
}

export interface TaskTransitionResult {
  readonly task: TaskRecord;
  readonly unblockedTaskIds: string[];
}

export interface CreateDispatchInput {
  readonly id?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly agentId: string;
  readonly executionSessionId: string;
  readonly operationId?: string;
  readonly orderingScope?: string;
  readonly fencingEpoch?: number;
  readonly attempt?: number;
  readonly payload?: unknown;
  readonly markTaskInProgress?: boolean;
  readonly nowMs?: number;
}

export interface CreateDispatchResult {
  readonly dispatch: DispatchRecordV2;
  readonly outboxItem: TransactionalOutboxItem;
}

export interface DispatchRecoveryItem {
  readonly dispatch: DispatchRecordV2;
  readonly resultRecorded: boolean;
  readonly executionUncertain: boolean;
  readonly executionNotEnded: boolean;
  readonly resourceReleaseUnconfirmed: boolean;
  readonly resourceNotReleased: boolean;
}

interface RunRow {
  id: string;
  project_id: string | null;
  conversation_id: string | null;
  coordinator_agent_id: string | null;
  title: string;
  status: OrchestrationRunStatus;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
}

interface TaskRow {
  id: string;
  run_id: string;
  project_id: string | null;
  assigned_agent_id: string | null;
  title: string;
  description: string;
  depends_on_task_ids_json: string;
  acceptance_criteria_json: string;
  status: TaskStatus;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface DispatchRow {
  id: string;
  run_id: string | null;
  task_id: string | null;
  agent_id: string;
  execution_session_id: string;
  operation_id: string;
  attempt: number;
  result_state: DispatchResultState;
  execution_state: DispatchExecutionState;
  resource_state: DispatchResourceState;
  summary: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const RUN_TRANSITIONS: Record<OrchestrationRunStatus, readonly OrchestrationRunStatus[]> = {
  pending: ['running', 'paused', 'failed', 'cancelled'],
  running: ['paused', 'completed', 'failed', 'cancelled'],
  paused: ['running', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
};

const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ['blocked', 'ready', 'cancelled'],
  blocked: ['ready', 'failed', 'cancelled'],
  ready: ['in_progress', 'blocked', 'failed', 'cancelled'],
  in_progress: ['in_review', 'completed', 'failed', 'cancelled', 'ready'],
  in_review: ['completed', 'in_progress', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
};

const EXECUTION_STATE_TRANSITIONS: Record<DispatchExecutionState, readonly DispatchExecutionState[]> = {
  pending: ['running', 'execution_ended', 'uncertain'],
  running: ['execution_ended', 'uncertain'],
  uncertain: ['execution_ended'],
  execution_ended: [],
};

const RESOURCE_STATE_TRANSITIONS: Record<DispatchResourceState, readonly DispatchResourceState[]> = {
  held: ['releasing', 'release_pending', 'release_unconfirmed', 'resources_released'],
  releasing: ['resources_released', 'release_pending', 'release_unconfirmed'],
  release_pending: ['releasing', 'resources_released', 'release_unconfirmed'],
  release_unconfirmed: ['releasing', 'resources_released'],
  resources_released: [],
};

const RUN_COLS = 'id, project_id, conversation_id, coordinator_agent_id, title, status, created_at, updated_at, ended_at';
const TASK_COLS = 'id, run_id, project_id, assigned_agent_id, title, description, depends_on_task_ids_json, acceptance_criteria_json, status, created_at, updated_at, completed_at';
const DISPATCH_COLS = 'id, run_id, task_id, agent_id, execution_session_id, operation_id, attempt, result_state, execution_state, resource_state, summary, error, created_at, updated_at';

function toIso(ms: number): string {
  if (!Number.isFinite(ms)) throw new RunTaskStoreError('INVALID_INPUT', `Invalid timestamp ms: ${ms}`);
  return new Date(ms).toISOString();
}

function sanitizeOptionalText(value: string | undefined, maxLen = 4000): string | null {
  if (value === undefined) return null;
  return redactSecrets(value).slice(0, maxLen);
}

function parseJsonStringArray(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((v): v is string => typeof v === 'string');
}

function rowToRun(row: RunRow): OrchestrationRunRecord {
  return OrchestrationRunSchema.parse({
    id: row.id,
    ...(row.project_id !== null ? { projectId: row.project_id } : {}),
    ...(row.conversation_id !== null ? { conversationId: row.conversation_id } : {}),
    ...(row.coordinator_agent_id !== null ? { coordinatorAgentId: row.coordinator_agent_id } : {}),
    title: row.title,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
  });
}

function rowToTask(row: TaskRow): TaskRecord {
  return TaskRecordSchema.parse({
    id: row.id,
    runId: row.run_id,
    ...(row.project_id !== null ? { projectId: row.project_id } : {}),
    ...(row.assigned_agent_id !== null ? { assignedAgentId: row.assigned_agent_id } : {}),
    title: row.title,
    description: row.description,
    dependsOnTaskIds: parseJsonStringArray(row.depends_on_task_ids_json),
    acceptanceCriteria: parseJsonStringArray(row.acceptance_criteria_json),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
  });
}

function rowToDispatch(row: DispatchRow): DispatchRecordV2 {
  return DispatchRecordV2Schema.parse({
    id: row.id,
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    ...(row.task_id !== null ? { taskId: row.task_id } : {}),
    agentId: row.agent_id,
    executionSessionId: row.execution_session_id,
    operationId: row.operation_id,
    attempt: Number(row.attempt),
    resultState: row.result_state,
    executionState: row.execution_state,
    resourceState: row.resource_state,
    ...(row.summary !== null ? { summary: row.summary } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function toRecoveryItem(dispatch: DispatchRecordV2): DispatchRecoveryItem {
  return {
    dispatch,
    resultRecorded: dispatch.resultState !== 'pending',
    executionUncertain: dispatch.executionState === 'uncertain',
    executionNotEnded: dispatch.executionState !== 'execution_ended',
    resourceReleaseUnconfirmed: dispatch.resourceState === 'release_unconfirmed',
    resourceNotReleased: dispatch.resourceState !== 'resources_released',
  };
}

function assertValidOptionalId(schema: { safeParse: (v: unknown) => { success: boolean } }, value: string | undefined, label: string): void {
  if (value !== undefined && !schema.safeParse(value).success) {
    throw new RunTaskStoreError('INVALID_INPUT', `Invalid ${label}: ${value}`);
  }
}

function selectRunRow(rawDb: DatabaseSync, runId: string): RunRow | undefined {
  return rawDb.prepare(`SELECT ${RUN_COLS} FROM runs WHERE id = ?`).get(runId) as unknown as RunRow | undefined;
}

function selectTaskRow(rawDb: DatabaseSync, taskId: string): TaskRow | undefined {
  return rawDb.prepare(`SELECT ${TASK_COLS} FROM tasks WHERE id = ?`).get(taskId) as unknown as TaskRow | undefined;
}

function selectDispatchRow(rawDb: DatabaseSync, dispatchId: string): DispatchRow | undefined {
  return rawDb.prepare(`SELECT ${DISPATCH_COLS} FROM dispatches WHERE id = ?`).get(dispatchId) as unknown as DispatchRow | undefined;
}

function detectDependencyCycle(
  taskId: string,
  candidateDeps: readonly string[],
  existingTasks: readonly TaskRow[],
): string[] | undefined {
  if (candidateDeps.includes(taskId)) {
    return [taskId, taskId];
  }
  const depsByTask = new Map<string, string[]>();
  for (const row of existingTasks) {
    depsByTask.set(row.id, parseJsonStringArray(row.depends_on_task_ids_json));
  }
  depsByTask.set(taskId, [...candidateDeps]);

  // DFS from candidateDeps to see if any dependency path leads back to taskId.
  const visited = new Set<string>();
  const path: string[] = [taskId];

  const dfs = (current: string): boolean => {
    if (current === taskId) {
      path.push(taskId);
      return true;
    }
    if (visited.has(current)) return false;
    visited.add(current);
    path.push(current);
    for (const next of depsByTask.get(current) ?? []) {
      if (dfs(next)) return true;
    }
    path.pop();
    return false;
  };

  for (const dep of candidateDeps) {
    if (dfs(dep)) return path;
  }
  return undefined;
}

/**
 * Durable WP-4 Run, Task DAG, and single-attempt Dispatch store built atop `LatticeDb` and `TransactionalOutbox`.
 * Enforces acyclic task dependencies with automatic prerequisite unblocking, strict 3-state separation
 * (`resultState` != `executionState` != `resourceState`), and conservative transactional outbox enqueue
 * inside the same `BEGIN IMMEDIATE` transaction.
 */
export class RunTaskStore {
  private readonly db: LatticeDb;
  private readonly outbox: TransactionalOutbox;
  private readonly now: () => Date;
  private markedSqliteOnly = false;

  constructor(db: LatticeDb, outbox: TransactionalOutbox, options: { readonly now?: () => Date } = {}) {
    this.db = db;
    this.outbox = outbox;
    this.now = options.now ?? (() => new Date());
  }

  private nowMs(override?: number): number {
    return override ?? this.now().getTime();
  }

  // --- Run lifecycle ---

  createRun(input: CreateRunInput): OrchestrationRunRecord {
    const id = input.id ?? `run_${randomUUID()}`;
    if (!OrchestrationRunIdSchema.safeParse(id).success) {
      throw new RunTaskStoreError('INVALID_INPUT', `Invalid runId: ${id}`);
    }
    const title = input.title.trim();
    if (!title || title.length > 200) {
      throw new RunTaskStoreError('INVALID_INPUT', 'Run title must be 1..200 non-empty characters');
    }
    assertValidOptionalId(ProjectIdSchema, input.projectId, 'projectId');
    assertValidOptionalId(ConversationIdSchema, input.conversationId, 'conversationId');
    assertValidOptionalId(PersistentAgentIdSchema, input.coordinatorAgentId, 'coordinatorAgentId');

    const status: OrchestrationRunStatus = input.initialStatus ?? 'pending';
    const nowIso = toIso(this.nowMs(input.nowMs));

    const created = this.db.transaction((raw) => {
      if (selectRunRow(raw, id)) {
        throw new RunTaskStoreError('CONFLICT', `Run already exists: ${id}`);
      }
      if (!this.markedSqliteOnly) {
        this.db.markSqliteOnlyFeature('orchestration_v2');
      }
      raw
        .prepare(
          `INSERT INTO runs(id, project_id, conversation_id, coordinator_agent_id, title, status, created_at, updated_at, ended_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          input.projectId ?? null,
          input.conversationId ?? null,
          input.coordinatorAgentId ?? null,
          title,
          status,
          nowIso,
          nowIso,
        );
      return rowToRun(selectRunRow(raw, id)!);
    });
    this.markedSqliteOnly = true;
    return created;
  }

  getRun(runId: string): OrchestrationRunRecord | undefined {
    const row = selectRunRow(this.db.rawDb, runId);
    return row ? rowToRun(row) : undefined;
  }

  listRuns(filter: { readonly projectId?: string; readonly status?: OrchestrationRunStatus } = {}): OrchestrationRunRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.projectId !== undefined) {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.rawDb
      .prepare(`SELECT ${RUN_COLS} FROM runs ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as unknown as RunRow[];
    return rows.map(rowToRun);
  }

  transitionRun(runId: string, targetStatus: OrchestrationRunStatus, options: { readonly nowMs?: number } = {}): OrchestrationRunRecord {
    const nowIso = toIso(this.nowMs(options.nowMs));
    return this.db.transaction((raw) => {
      const current = selectRunRow(raw, runId);
      if (!current) {
        throw new RunTaskStoreError('NOT_FOUND', `Run not found: ${runId}`);
      }
      if (!RUN_TRANSITIONS[current.status].includes(targetStatus)) {
        throw new RunTaskStoreError('INVALID_TRANSITION', `Invalid run transition for ${runId}: ${current.status} -> ${targetStatus}`);
      }
      if (targetStatus === 'completed' || targetStatus === 'failed') {
        const unsettledDispatch = raw
          .prepare(
            `SELECT id, result_state, execution_state, resource_state
             FROM dispatches
             WHERE run_id = ?
               AND (
                 result_state = 'pending'
                 OR execution_state != 'execution_ended'
                 OR resource_state != 'resources_released'
               )
             LIMIT 1`,
          )
          .get(runId) as
          | { id: string; result_state: string; execution_state: string; resource_state: string }
          | undefined;
        if (unsettledDispatch) {
          throw new RunTaskStoreError(
            'CONFLICT',
            `ACTIVE_CUSTODY_PRESENT: Cannot transition run ${runId} to ${targetStatus} while dispatch ${unsettledDispatch.id} remains unsettled (result=${unsettledDispatch.result_state}, execution=${unsettledDispatch.execution_state}, resource=${unsettledDispatch.resource_state}).`,
          );
        }
        const activeOrUncertainOutbox = raw
          .prepare(
            `SELECT o.operation_id, o.state
             FROM outbox o
             WHERE (
               o.state IN ('submitting', 'uncertain')
               AND (
                 o.operation_id IN (SELECT operation_id FROM dispatches WHERE run_id = ?)
                 OR o.operation_id IN (SELECT operation_id FROM mailbox WHERE run_id = ? AND operation_id IS NOT NULL)
               )
             ) OR (
               o.state = 'reserved'
               AND o.operation_id IN (
                 SELECT operation_id FROM mailbox
                 WHERE run_id = ?
                   AND status = 'pending'
                   AND kind IN ('worker_done', 'worker_failed')
                   AND operation_id IS NOT NULL
               )
             )
             LIMIT 1`,
          )
          .get(runId, runId, runId) as { operation_id: string; state: string } | undefined;
        if (activeOrUncertainOutbox) {
          throw new RunTaskStoreError(
            'CONFLICT',
            `ACTIVE_CUSTODY_PRESENT: Cannot transition run ${runId} to ${targetStatus} while outbox operation ${activeOrUncertainOutbox.operation_id} is ${activeOrUncertainOutbox.state}.`,
          );
        }
      }
      const endedAt = targetStatus === 'completed' || targetStatus === 'failed' || targetStatus === 'cancelled'
        ? nowIso
        : current.ended_at;
      raw
        .prepare('UPDATE runs SET status = ?, updated_at = ?, ended_at = ? WHERE id = ?')
        .run(targetStatus, nowIso, endedAt, runId);
      return rowToRun(selectRunRow(raw, runId)!);
    });
  }

  setRunCoordinator(
    runId: string,
    coordinatorAgentId: string | undefined,
    options: { readonly nowMs?: number } = {},
  ): OrchestrationRunRecord {
    assertValidOptionalId(PersistentAgentIdSchema, coordinatorAgentId, 'coordinatorAgentId');
    const nowIso = toIso(this.nowMs(options.nowMs));
    return this.db.transaction((raw) => {
      const current = selectRunRow(raw, runId);
      if (!current) {
        throw new RunTaskStoreError('NOT_FOUND', `Run not found: ${runId}`);
      }
      raw
        .prepare('UPDATE runs SET coordinator_agent_id = ?, updated_at = ? WHERE id = ?')
        .run(coordinatorAgentId ?? null, nowIso, runId);
      return rowToRun(selectRunRow(raw, runId)!);
    });
  }

  // --- Task DAG lifecycle ---

  createTask(input: CreateTaskInput): TaskRecord {
    const id = input.id ?? `task_${randomUUID()}`;
    if (!TaskIdSchema.safeParse(id).success) {
      throw new RunTaskStoreError('INVALID_INPUT', `Invalid taskId: ${id}`);
    }
    if (!OrchestrationRunIdSchema.safeParse(input.runId).success) {
      throw new RunTaskStoreError('INVALID_INPUT', `Invalid runId: ${input.runId}`);
    }
    const title = input.title.trim();
    if (!title || title.length > 240) {
      throw new RunTaskStoreError('INVALID_INPUT', 'Task title must be 1..240 non-empty characters');
    }
    assertValidOptionalId(ProjectIdSchema, input.projectId, 'projectId');
    assertValidOptionalId(PersistentAgentIdSchema, input.assignedAgentId, 'assignedAgentId');

    const deps = [...new Set(input.dependsOnTaskIds ?? [])];
    for (const dep of deps) {
      if (!TaskIdSchema.safeParse(dep).success) {
        throw new RunTaskStoreError('INVALID_INPUT', `Invalid dependency taskId: ${dep}`);
      }
    }
    const criteria = (input.acceptanceCriteria ?? []).map((c) => c.trim());
    if (criteria.some((c) => c.length === 0)) {
      throw new RunTaskStoreError('INVALID_INPUT', 'Acceptance criteria entries must be non-empty');
    }

    const nowIso = toIso(this.nowMs(input.nowMs));

    return this.db.transaction((raw) => {
      const run = selectRunRow(raw, input.runId);
      if (!run) {
        throw new RunTaskStoreError('NOT_FOUND', `Run not found: ${input.runId}`);
      }
      if (selectTaskRow(raw, id)) {
        throw new RunTaskStoreError('CONFLICT', `Task already exists: ${id}`);
      }

      const runTasks = raw
        .prepare(`SELECT ${TASK_COLS} FROM tasks WHERE run_id = ?`)
        .all(input.runId) as unknown as TaskRow[];
      const byId = new Map(runTasks.map((row) => [row.id, row]));

      if (deps.includes(id)) {
        throw new RunTaskStoreError('CYCLE_DETECTED', `Task ${id} cannot depend on itself`);
      }
      for (const dep of deps) {
        if (!byId.has(dep)) {
          const elsewhere = selectTaskRow(raw, dep);
          if (elsewhere) {
            throw new RunTaskStoreError('INVALID_INPUT', `Dependency ${dep} belongs to a different run (${elsewhere.run_id})`);
          }
          throw new RunTaskStoreError('NOT_FOUND', `Dependency task not found: ${dep}`);
        }
      }

      const cycle = detectDependencyCycle(id, deps, runTasks);
      if (cycle) {
        throw new RunTaskStoreError('CYCLE_DETECTED', `Dependency cycle detected: ${cycle.join(' -> ')}`);
      }

      const allDepsCompleted = deps.every((dep) => byId.get(dep)?.status === 'completed');
      const status: TaskStatus = input.initialStatus === 'pending'
        ? 'pending'
        : (allDepsCompleted ? 'ready' : 'blocked');

      raw
        .prepare(
          `INSERT INTO tasks(
            id, run_id, project_id, assigned_agent_id, title, description,
            depends_on_task_ids_json, acceptance_criteria_json, status, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          id,
          input.runId,
          input.projectId ?? run.project_id ?? null,
          input.assignedAgentId ?? null,
          title,
          input.description,
          JSON.stringify(deps),
          JSON.stringify(criteria),
          status,
          nowIso,
          nowIso,
        );

      return rowToTask(selectTaskRow(raw, id)!);
    });
  }

  getTask(taskId: string): TaskRecord | undefined {
    const row = selectTaskRow(this.db.rawDb, taskId);
    return row ? rowToTask(row) : undefined;
  }

  listTasks(runId: string, filter: { readonly status?: TaskStatus; readonly assignedAgentId?: string } = {}): TaskRecord[] {
    const clauses = ['run_id = ?'];
    const params: string[] = [runId];
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.assignedAgentId !== undefined) {
      clauses.push('assigned_agent_id = ?');
      params.push(filter.assignedAgentId);
    }
    const rows = this.db.rawDb
      .prepare(`SELECT ${TASK_COLS} FROM tasks WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as unknown as TaskRow[];
    return rows.map(rowToTask);
  }

  listReadyTasks(runId: string): TaskRecord[] {
    return this.listTasks(runId, { status: 'ready' });
  }

  setTaskDependencies(taskId: string, dependsOnTaskIds: readonly string[], options: { readonly nowMs?: number } = {}): TaskRecord {
    const deps = [...new Set(dependsOnTaskIds)];
    for (const dep of deps) {
      if (!TaskIdSchema.safeParse(dep).success) {
        throw new RunTaskStoreError('INVALID_INPUT', `Invalid dependency taskId: ${dep}`);
      }
    }
    const nowIso = toIso(this.nowMs(options.nowMs));

    return this.db.transaction((raw) => {
      const current = selectTaskRow(raw, taskId);
      if (!current) {
        throw new RunTaskStoreError('NOT_FOUND', `Task not found: ${taskId}`);
      }
      if (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled') {
        throw new RunTaskStoreError('INVALID_TRANSITION', `Cannot alter dependencies of terminal task ${taskId} (${current.status})`);
      }

      const runTasks = raw
        .prepare(`SELECT ${TASK_COLS} FROM tasks WHERE run_id = ?`)
        .all(current.run_id) as unknown as TaskRow[];
      const byId = new Map(runTasks.map((row) => [row.id, row]));

      for (const dep of deps) {
        if (dep === taskId) {
          throw new RunTaskStoreError('CYCLE_DETECTED', `Task ${taskId} cannot depend on itself`);
        }
        if (!byId.has(dep)) {
          throw new RunTaskStoreError('NOT_FOUND', `Dependency task not found in run ${current.run_id}: ${dep}`);
        }
      }

      const cycle = detectDependencyCycle(taskId, deps, runTasks);
      if (cycle) {
        throw new RunTaskStoreError('CYCLE_DETECTED', `Dependency cycle detected: ${cycle.join(' -> ')}`);
      }

      const allDepsCompleted = deps.every((dep) => byId.get(dep)?.status === 'completed');
      let nextStatus = current.status;
      if (current.status === 'ready' && !allDepsCompleted) {
        nextStatus = 'blocked';
      } else if (current.status === 'blocked' && allDepsCompleted) {
        nextStatus = 'ready';
      }

      raw
        .prepare('UPDATE tasks SET depends_on_task_ids_json = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(deps), nextStatus, nowIso, taskId);
      return rowToTask(selectTaskRow(raw, taskId)!);
    });
  }

  transitionTask(taskId: string, targetStatus: TaskStatus, options: { readonly nowMs?: number } = {}): TaskTransitionResult {
    const nowIso = toIso(this.nowMs(options.nowMs));

    return this.db.transaction((raw) => {
      const current = selectTaskRow(raw, taskId);
      if (!current) {
        throw new RunTaskStoreError('NOT_FOUND', `Task not found: ${taskId}`);
      }
      if (!TASK_TRANSITIONS[current.status].includes(targetStatus)) {
        throw new RunTaskStoreError('INVALID_TRANSITION', `Invalid task transition for ${taskId}: ${current.status} -> ${targetStatus}`);
      }

      const runTasks = raw
        .prepare(`SELECT ${TASK_COLS} FROM tasks WHERE run_id = ? ORDER BY created_at ASC, rowid ASC`)
        .all(current.run_id) as unknown as TaskRow[];
      const statusById = new Map<string, TaskStatus>(runTasks.map((r) => [r.id, r.status]));

      if (targetStatus === 'ready' || targetStatus === 'in_progress') {
        const deps = parseJsonStringArray(current.depends_on_task_ids_json);
        const unmet = deps.filter((dep) => statusById.get(dep) !== 'completed');
        if (unmet.length > 0) {
          throw new RunTaskStoreError(
            'UNMET_DEPENDENCIES',
            `Task ${taskId} cannot transition to ${targetStatus} while prerequisites remain incomplete: ${unmet.join(', ')}`,
          );
        }
      }

      const completedAt = targetStatus === 'completed' ? nowIso : current.completed_at;
      raw
        .prepare('UPDATE tasks SET status = ?, updated_at = ?, completed_at = ? WHERE id = ?')
        .run(targetStatus, nowIso, completedAt, taskId);
      statusById.set(taskId, targetStatus);

      const unblockedTaskIds: string[] = [];
      if (targetStatus === 'completed') {
        for (const candidate of runTasks) {
          if (candidate.id === taskId || candidate.status !== 'blocked') continue;
          const candidateDeps = parseJsonStringArray(candidate.depends_on_task_ids_json);
          if (candidateDeps.includes(taskId) && candidateDeps.every((dep) => statusById.get(dep) === 'completed')) {
            raw
              .prepare("UPDATE tasks SET status = 'ready', updated_at = ? WHERE id = ? AND status = 'blocked'")
              .run(nowIso, candidate.id);
            statusById.set(candidate.id, 'ready');
            unblockedTaskIds.push(candidate.id);
          }
        }
      }

      return {
        task: rowToTask(selectTaskRow(raw, taskId)!),
        unblockedTaskIds,
      };
    });
  }

  completeTask(taskId: string, options: { readonly nowMs?: number } = {}): TaskTransitionResult {
    return this.transitionTask(taskId, 'completed', options);
  }

  reopenTask(taskId: string, reason: string, options: { readonly nowMs?: number } = {}): TaskRecord {
    if (!reason.trim()) {
      throw new RunTaskStoreError('INVALID_INPUT', 'Reopen reason must be non-empty');
    }
    const nowIso = toIso(this.nowMs(options.nowMs));

    return this.db.transaction((raw) => {
      const current = selectTaskRow(raw, taskId);
      if (!current) {
        throw new RunTaskStoreError('NOT_FOUND', `Task not found: ${taskId}`);
      }
      if (current.status !== 'completed' && current.status !== 'in_review') {
        throw new RunTaskStoreError(
          'INVALID_TRANSITION',
          `Task ${taskId} can only be reopened from completed or in_review (current: ${current.status})`,
        );
      }
      raw
        .prepare("UPDATE tasks SET status = 'in_progress', updated_at = ?, completed_at = NULL WHERE id = ?")
        .run(nowIso, taskId);
      return rowToTask(selectTaskRow(raw, taskId)!);
    });
  }

  // --- Single-attempt Dispatches with strict 3-state separation ---

  createDispatch(input: CreateDispatchInput): CreateDispatchResult {
    const id = input.id ?? `disp_${randomUUID()}`;
    if (!DispatchIdSchema.safeParse(id).success) {
      throw new RunTaskStoreError('INVALID_INPUT', `Invalid dispatchId: ${id}`);
    }
    if (!PersistentAgentIdSchema.safeParse(input.agentId).success) {
      throw new RunTaskStoreError('INVALID_INPUT', `Invalid agentId: ${input.agentId}`);
    }
    if (!ExecutionSessionIdSchema.safeParse(input.executionSessionId).success) {
      throw new RunTaskStoreError('INVALID_INPUT', `Invalid executionSessionId: ${input.executionSessionId}`);
    }
    assertValidOptionalId(OrchestrationRunIdSchema, input.runId, 'runId');
    assertValidOptionalId(TaskIdSchema, input.taskId, 'taskId');

    const operationId = input.operationId ?? `op_disp_${id}`;
    if (!OperationIdSchema.safeParse(operationId).success) {
      throw new RunTaskStoreError('INVALID_INPUT', `Invalid operationId: ${operationId}`);
    }
    if (input.attempt !== undefined && (!Number.isInteger(input.attempt) || input.attempt < 1)) {
      throw new RunTaskStoreError('INVALID_INPUT', `Dispatch attempt must be a positive integer: ${String(input.attempt)}`);
    }

    const nowMs = this.nowMs(input.nowMs);
    const nowIso = toIso(nowMs);

    return this.db.transaction((raw) => {
      if (selectDispatchRow(raw, id)) {
        throw new RunTaskStoreError('CONFLICT', `Dispatch already exists: ${id}`);
      }
      const existingOpDispatch = raw
        .prepare('SELECT id FROM dispatches WHERE operation_id = ?')
        .get(operationId) as { id: string } | undefined;
      if (existingOpDispatch) {
        throw new RunTaskStoreError('CONFLICT', `Dispatch operationId already in use by ${existingOpDispatch.id}: ${operationId}`);
      }

      let resolvedRunId = input.runId;
      if (input.taskId !== undefined) {
        const task = selectTaskRow(raw, input.taskId);
        if (!task) {
          throw new RunTaskStoreError('NOT_FOUND', `Task not found: ${input.taskId}`);
        }
        if (resolvedRunId !== undefined && resolvedRunId !== task.run_id) {
          throw new RunTaskStoreError('INVALID_INPUT', `Task ${input.taskId} belongs to run ${task.run_id}, not ${resolvedRunId}`);
        }
        resolvedRunId = task.run_id;

        if (task.status === 'blocked' || task.status === 'pending') {
          throw new RunTaskStoreError('UNMET_DEPENDENCIES', `Cannot dispatch task ${task.id} while status is ${task.status}`);
        }
        if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
          throw new RunTaskStoreError('INVALID_TRANSITION', `Cannot dispatch terminal task ${task.id} (${task.status})`);
        }
        if (task.status === 'ready' && input.markTaskInProgress !== false) {
          raw.prepare("UPDATE tasks SET status = 'in_progress', updated_at = ? WHERE id = ?").run(nowIso, task.id);
        }
      } else if (resolvedRunId !== undefined) {
        if (!selectRunRow(raw, resolvedRunId)) {
          throw new RunTaskStoreError('NOT_FOUND', `Run not found: ${resolvedRunId}`);
        }
      }

      let attempt = input.attempt;
      if (attempt === undefined) {
        if (input.taskId !== undefined) {
          const maxRow = raw
            .prepare('SELECT COALESCE(MAX(attempt), 0) AS max_attempt FROM dispatches WHERE task_id = ?')
            .get(input.taskId) as { max_attempt: number };
          attempt = Number(maxRow.max_attempt) + 1;
        } else {
          attempt = 1;
        }
      } else if (input.taskId !== undefined) {
        const dup = raw
          .prepare('SELECT id FROM dispatches WHERE task_id = ? AND attempt = ?')
          .get(input.taskId, attempt) as { id: string } | undefined;
        if (dup) {
          throw new RunTaskStoreError('CONFLICT', `Task ${input.taskId} already has dispatch ${dup.id} for attempt ${attempt}`);
        }
      }

      raw
        .prepare(
          `INSERT INTO dispatches(
            id, run_id, task_id, agent_id, execution_session_id, operation_id, attempt,
            result_state, execution_state, resource_state, summary, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', 'held', NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          resolvedRunId ?? null,
          input.taskId ?? null,
          input.agentId,
          input.executionSessionId,
          operationId,
          attempt,
          nowIso,
          nowIso,
        );

      const orderingScope = input.orderingScope
        ?? (input.taskId ? `task:${input.taskId}` : `agent:${input.agentId}`);

      const payloadJson = JSON.stringify({
        dispatchId: id,
        runId: resolvedRunId,
        taskId: input.taskId,
        agentId: input.agentId,
        executionSessionId: input.executionSessionId,
        attempt,
        ...(input.payload !== undefined ? { payload: input.payload } : {}),
      });

      // Atomic conservative outbox enqueue in the SAME BEGIN IMMEDIATE transaction.
      const { item: outboxItem } = this.outbox.enqueueInTx(raw, {
        operationId,
        orderingScope,
        fencingEpoch: input.fencingEpoch ?? 0,
        kind: 'task_dispatch',
        requiresConservativeReconciliation: true,
        payloadJson,
        nowMs,
      });

      return {
        dispatch: rowToDispatch(selectDispatchRow(raw, id)!),
        outboxItem,
      };
    });
  }

  /**
   * Records the single-attempt outcome (`resultState`) ONLY.
   * Strictly preserves `executionState` and `resourceState`: recording a result NEVER implies
   * execution has ended or resources have been released.
   */
  recordResult(
    dispatchId: string,
    resultState: Exclude<DispatchResultState, 'pending'>,
    options: { readonly summary?: string; readonly error?: string; readonly nowMs?: number } = {},
  ): DispatchRecordV2 {
    const nowIso = toIso(this.nowMs(options.nowMs));
    const safeSummary = sanitizeOptionalText(options.summary, 8000);
    const safeError = sanitizeOptionalText(options.error, 2000);

    return this.db.transaction((raw) => {
      const current = selectDispatchRow(raw, dispatchId);
      if (!current) {
        throw new RunTaskStoreError('NOT_FOUND', `Dispatch not found: ${dispatchId}`);
      }
      if (current.result_state !== 'pending') {
        throw new RunTaskStoreError(
          'INVALID_TRANSITION',
          `Single-attempt dispatch ${dispatchId} already recorded resultState=${current.result_state}; create a new dispatch attempt instead`,
        );
      }
      raw
        .prepare(
          `UPDATE dispatches
           SET result_state = ?, summary = COALESCE(?, summary), error = COALESCE(?, error), updated_at = ?
           WHERE id = ?`,
        )
        .run(resultState, safeSummary, safeError, nowIso, dispatchId);
      return rowToDispatch(selectDispatchRow(raw, dispatchId)!);
    });
  }

  /**
   * Updates `executionState` ONLY, independent of `resultState` and `resourceState`.
   */
  updateExecutionState(
    dispatchId: string,
    executionState: Exclude<DispatchExecutionState, 'pending'>,
    options: { readonly error?: string; readonly nowMs?: number } = {},
  ): DispatchRecordV2 {
    const nowIso = toIso(this.nowMs(options.nowMs));
    const safeError = sanitizeOptionalText(options.error, 2000);

    return this.db.transaction((raw) => {
      const current = selectDispatchRow(raw, dispatchId);
      if (!current) {
        throw new RunTaskStoreError('NOT_FOUND', `Dispatch not found: ${dispatchId}`);
      }
      if (!EXECUTION_STATE_TRANSITIONS[current.execution_state].includes(executionState)) {
        throw new RunTaskStoreError(
          'INVALID_TRANSITION',
          `Invalid dispatch executionState transition for ${dispatchId}: ${current.execution_state} -> ${executionState}`,
        );
      }
      raw
        .prepare(
          `UPDATE dispatches
           SET execution_state = ?, error = COALESCE(?, error), updated_at = ?
           WHERE id = ?`,
        )
        .run(executionState, safeError, nowIso, dispatchId);
      return rowToDispatch(selectDispatchRow(raw, dispatchId)!);
    });
  }

  /**
   * Updates `resourceState` ONLY, independent of `resultState` and `executionState`.
   */
  updateResourceState(
    dispatchId: string,
    resourceState: Exclude<DispatchResourceState, 'held'>,
    options: { readonly error?: string; readonly nowMs?: number } = {},
  ): DispatchRecordV2 {
    const nowIso = toIso(this.nowMs(options.nowMs));
    const safeError = sanitizeOptionalText(options.error, 2000);

    return this.db.transaction((raw) => {
      const current = selectDispatchRow(raw, dispatchId);
      if (!current) {
        throw new RunTaskStoreError('NOT_FOUND', `Dispatch not found: ${dispatchId}`);
      }
      if (!RESOURCE_STATE_TRANSITIONS[current.resource_state].includes(resourceState)) {
        throw new RunTaskStoreError(
          'INVALID_TRANSITION',
          `Invalid dispatch resourceState transition for ${dispatchId}: ${current.resource_state} -> ${resourceState}`,
        );
      }
      raw
        .prepare(
          `UPDATE dispatches
           SET resource_state = ?, error = COALESCE(?, error), updated_at = ?
           WHERE id = ?`,
        )
        .run(resourceState, safeError, nowIso, dispatchId);
      return rowToDispatch(selectDispatchRow(raw, dispatchId)!);
    });
  }

  getDispatch(dispatchId: string): DispatchRecordV2 | undefined {
    const row = selectDispatchRow(this.db.rawDb, dispatchId);
    return row ? rowToDispatch(row) : undefined;
  }

  getDispatchByOperationId(operationId: string): DispatchRecordV2 | undefined {
    const row = this.db.rawDb
      .prepare(`SELECT ${DISPATCH_COLS} FROM dispatches WHERE operation_id = ?`)
      .get(operationId) as unknown as DispatchRow | undefined;
    return row ? rowToDispatch(row) : undefined;
  }

  listDispatches(filter: { readonly runId?: string; readonly taskId?: string; readonly agentId?: string } = {}): DispatchRecordV2[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.runId !== undefined) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.taskId !== undefined) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.agentId !== undefined) {
      clauses.push('agent_id = ?');
      params.push(filter.agentId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.rawDb
      .prepare(`SELECT ${DISPATCH_COLS} FROM dispatches ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as unknown as DispatchRow[];
    return rows.map(rowToDispatch);
  }

  isDispatchFullySettled(dispatch: DispatchRecordV2): boolean {
    return (
      dispatch.resultState !== 'pending'
      && dispatch.executionState === 'execution_ended'
      && dispatch.resourceState === 'resources_released'
    );
  }

  /**
   * Surfaces every dispatch whose execution is `uncertain`, whose resources are `release_unconfirmed` or
   * `release_pending`, or whose result has been recorded while execution or resources are still unsettled.
   */
  listDispatchesNeedingRecovery(
    filter: { readonly runId?: string; readonly taskId?: string; readonly agentId?: string } = {},
  ): DispatchRecoveryItem[] {
    const clauses = [
      `(
        execution_state = 'uncertain'
        OR resource_state IN ('release_unconfirmed', 'release_pending')
        OR (result_state != 'pending' AND (execution_state != 'execution_ended' OR resource_state != 'resources_released'))
      )`,
    ];
    const params: string[] = [];
    if (filter.runId !== undefined) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.taskId !== undefined) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.agentId !== undefined) {
      clauses.push('agent_id = ?');
      params.push(filter.agentId);
    }
    const rows = this.db.rawDb
      .prepare(`SELECT ${DISPATCH_COLS} FROM dispatches WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as unknown as DispatchRow[];
    return rows.map((row) => toRecoveryItem(rowToDispatch(row)));
  }

  /**
   * Specifically surfaces dispatches where `resultState === 'succeeded'` while execution or resources
   * remain unsettled (for example `executionState === 'uncertain'` or `resourceState === 'release_unconfirmed'`).
   */
  listSucceededWithUnsettledExecutionOrResources(
    filter: { readonly runId?: string; readonly taskId?: string; readonly agentId?: string } = {},
  ): DispatchRecoveryItem[] {
    const clauses = [
      "result_state = 'succeeded'",
      "(execution_state != 'execution_ended' OR resource_state != 'resources_released')",
    ];
    const params: string[] = [];
    if (filter.runId !== undefined) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.taskId !== undefined) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.agentId !== undefined) {
      clauses.push('agent_id = ?');
      params.push(filter.agentId);
    }
    const rows = this.db.rawDb
      .prepare(`SELECT ${DISPATCH_COLS} FROM dispatches WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as unknown as DispatchRow[];
    return rows.map((row) => toRecoveryItem(rowToDispatch(row)));
  }

  listRecentRuns(limit = 25): OrchestrationRunRecord[] {
    const bounded = Math.max(1, Math.min(Math.floor(limit), 100));
    const rows = this.db.rawDb
      .prepare(`SELECT ${RUN_COLS} FROM runs ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(bounded) as unknown as RunRow[];
    return rows.map(rowToRun);
  }

  getOverviewCounts(): {
    readonly runs: number;
    readonly activeTasks: number;
    readonly blockedTasks: number;
    readonly uncertainDispatches: number;
  } {
    const runsRow = this.db.rawDb.prepare('SELECT COUNT(*) AS count FROM runs').get() as { count: number };
    const activeTasksRow = this.db.rawDb
      .prepare("SELECT COUNT(*) AS count FROM tasks WHERE status IN ('pending', 'ready', 'in_progress', 'in_review')")
      .get() as { count: number };
    const blockedTasksRow = this.db.rawDb
      .prepare("SELECT COUNT(*) AS count FROM tasks WHERE status = 'blocked'")
      .get() as { count: number };
    const uncertainDispatchesRow = this.db.rawDb
      .prepare(
        `SELECT COUNT(*) AS count FROM dispatches
         WHERE execution_state = 'uncertain'
            OR resource_state IN ('release_unconfirmed', 'release_pending')
            OR (result_state != 'pending' AND (execution_state != 'execution_ended' OR resource_state != 'resources_released'))`,
      )
      .get() as { count: number };

    return {
      runs: Number(runsRow.count),
      activeTasks: Number(activeTasksRow.count),
      blockedTasks: Number(blockedTasksRow.count),
      uncertainDispatches: Number(uncertainDispatchesRow.count),
    };
  }
}
