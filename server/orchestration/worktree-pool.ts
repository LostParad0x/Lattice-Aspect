import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type {
  NativeWorkspaceOverviewSnapshot,
  WorktreePoolClaimAdapter,
  WorktreePoolClaimRequest,
  WorktreePoolClaimResult,
  WorktreePoolState,
} from '../../shared/native-architecture-contracts.js';
import { WorktreePoolStateSchema } from '../../shared/native-architecture-contracts.js';
import { redactSecrets } from '../agents/redact.js';
import type { LatticeDb } from '../db/lattice-db.js';
import { coded } from '../lib/http.js';
import type {
  AgentWorktree,
  FileDiff,
  Selection,
  SelectiveResult,
  WorktreeScan,
  WorktreeService,
} from './worktrees.js';

export interface WorktreePoolLimits {
  readonly maxPreparedPerRepo: number;
  readonly maxTotalPrepared: number;
  readonly maxConcurrentPrep: number;
  readonly maxAgeMs: number;
}

export const DEFAULT_WORKTREE_POOL_LIMITS: WorktreePoolLimits = {
  maxPreparedPerRepo: 2,
  maxTotalPrepared: 6,
  maxConcurrentPrep: 2,
  maxAgeMs: 30 * 60 * 1000,
};

export interface WorktreePoolEntry {
  readonly id: string;
  readonly repositoryKey: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseCommitSha: string;
  readonly poolState: WorktreePoolState;
  readonly ownerAgentId?: string;
  readonly ownerSessionId?: string;
  readonly baseRef: string;
  readonly refreshedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorktreePrepPoolOptions {
  readonly limits?: Partial<WorktreePoolLimits>;
  readonly repositories?: Readonly<Record<string, string>>;
  readonly resolveRepositoryRoot?: (repositoryKey: string) => string | undefined;
  readonly defaultBaseRef?: string;
  readonly now?: () => Date;
}

export interface WarmPoolRequest {
  readonly repositoryKey: string;
  readonly projectRoot?: string;
  readonly count?: number;
  readonly baseRef?: string;
}

export interface WarmPoolResult {
  readonly repositoryKey: string;
  readonly prepared: WorktreePoolEntry[];
  readonly skippedDueToBounds: number;
  readonly evicted: string[];
}

export interface RefreshBaseRefOptions {
  readonly repositoryKey?: string;
  readonly baseRef?: string;
}

export interface RefreshBaseRefResult {
  readonly refreshed: WorktreePoolEntry[];
  readonly skippedNonIdle: number;
  readonly evicted: string[];
  readonly markedDirty: string[];
  readonly markedBroken: string[];
}

export interface ArchiveEntryResult {
  readonly entry: WorktreePoolEntry;
  readonly archived: boolean;
  readonly outcome: 'removed' | 'kept' | 'missing';
  readonly detail?: string;
}

export interface CanArchiveEntryResult {
  readonly canArchive: boolean;
  readonly reason?: string;
}

export type WorktreeOverviewEntry = NativeWorkspaceOverviewSnapshot['worktrees']['entries'][number];

export interface WorktreePoolOverview {
  readonly prepared: number;
  readonly claimed: number;
  readonly dirty: number;
  readonly archived: number;
  readonly broken: number;
  readonly entries: WorktreeOverviewEntry[];
}

/** Opt-in switch wiring WorktreeService to consume WorktreePrepPool (default OFF in BOTH v1 and v2). */
export { NATIVE_WORKTREE_POOL_USE_SWITCH, isWorktreePoolUseEnabled } from '../native-hosts/flags.js';

/** Sanitized System status summary for WorktreeService <-> WorktreePrepPool wiring (no raw OS paths or secrets). */
export interface WorktreePoolRuntimeStatus {
  readonly useEnabled: boolean;
  readonly boundToWorktreeService: boolean;
  readonly registeredRepoCount: number;
  readonly preparedCount: number;
  readonly activeCount: number;
  readonly poolClaims: number;
  readonly directFallbacks: number;
  readonly failClosedRefusals: number;
  readonly startupRemovedCount: number;
  readonly startupReconciled: boolean;
}

export interface WorktreePoolDrainReport {
  readonly removed: string[];
  readonly keptDirty: string[];
  readonly deferred?: number;
}

export interface WorktreePoolReconcileOptions {
  /** When true (startup reconcile), discards all idle unclaimed `prepared` worktrees tracked in SQLite. */
  readonly discardUnclaimedPrepared?: boolean;
  /** When true (switch OFF with pending unowned rows), also checks for missing folders on unowned recovery records. */
  readonly onlyUnownedPending?: boolean;
}

export interface WorktreePoolReconcileReport {
  readonly checked: number;
  readonly recoveredToArchived: string[];
  readonly recoveredToDirty: string[];
  readonly evictedExpired: string[];
  readonly markedBroken: string[];
  readonly preservedActive: string[];
  readonly removedUnclaimedPrepared?: string[];
  readonly removedOrphanedPaths?: string[];
}

export interface WorktreePoolStatus {
  readonly limits: WorktreePoolLimits;
  readonly activePrepCount: number;
  readonly counts: Record<WorktreePoolState, number>;
  readonly byRepository: Record<string, { readonly prepared: number; readonly active: number; readonly broken: number; readonly archived: number }>;
  readonly entries: WorktreePoolEntry[];
}

interface PoolEntryRow {
  id: string;
  repository_key: string;
  worktree_path: string;
  branch: string;
  base_commit_sha: string;
  pool_state: string;
  owner_agent_id: string | null;
  owner_session_id: string | null;
  base_ref: string;
  refreshed_at: string | null;
  created_at: string;
  updated_at: string;
}

const ACTIVE_WRITER_STATES = new Set<WorktreePoolState>(['claimed', 'dirty', 'integrating']);
const LIVE_ARCHIVE_BLOCKED_STATES = new Set<WorktreePoolState>(['claimed', 'integrating', 'preparing', 'refreshing']);
const RAW_OS_ABS_PATH_RE = /^(?:[a-zA-Z]:[\\/]|\\\\|\/)/;
const EXTRA_SECRET_KEY_JSON_RE = /(?:^|\/)[^/]+-key\.json$/i;

function sanitizeOverviewRepositoryKey(raw: string): string {
  const redacted = redactSecrets(raw).trim();
  if (!redacted) return 'repository';
  if (RAW_OS_ABS_PATH_RE.test(redacted) || redacted.includes('\\')) {
    const normalized = redacted.replace(/\\/g, '/').replace(/\/+$/, '');
    const base = path.posix.basename(normalized);
    return (base && base !== '.' && base !== '..' ? base : 'repository').slice(0, 120);
  }
  return redacted.slice(0, 120);
}

function rowToEntry(row: PoolEntryRow): WorktreePoolEntry {
  const poolState = WorktreePoolStateSchema.parse(row.pool_state);
  return {
    id: row.id,
    repositoryKey: row.repository_key,
    worktreePath: row.worktree_path,
    branch: row.branch,
    baseCommitSha: row.base_commit_sha,
    poolState,
    ...(row.owner_agent_id ? { ownerAgentId: row.owner_agent_id } : {}),
    ...(row.owner_session_id ? { ownerSessionId: row.owner_session_id } : {}),
    baseRef: row.base_ref,
    ...(row.refreshed_at ? { refreshedAt: row.refreshed_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeLimits(input?: Partial<WorktreePoolLimits>): WorktreePoolLimits {
  const merged: WorktreePoolLimits = {
    maxPreparedPerRepo: input?.maxPreparedPerRepo ?? DEFAULT_WORKTREE_POOL_LIMITS.maxPreparedPerRepo,
    maxTotalPrepared: input?.maxTotalPrepared ?? DEFAULT_WORKTREE_POOL_LIMITS.maxTotalPrepared,
    maxConcurrentPrep: input?.maxConcurrentPrep ?? DEFAULT_WORKTREE_POOL_LIMITS.maxConcurrentPrep,
    maxAgeMs: input?.maxAgeMs ?? DEFAULT_WORKTREE_POOL_LIMITS.maxAgeMs,
  };
  if (!Number.isInteger(merged.maxPreparedPerRepo) || merged.maxPreparedPerRepo < 0) {
    throw coded('maxPreparedPerRepo must be a non-negative integer.', 'BAD_REQUEST');
  }
  if (!Number.isInteger(merged.maxTotalPrepared) || merged.maxTotalPrepared < 0) {
    throw coded('maxTotalPrepared must be a non-negative integer.', 'BAD_REQUEST');
  }
  if (!Number.isInteger(merged.maxConcurrentPrep) || merged.maxConcurrentPrep < 1) {
    throw coded('maxConcurrentPrep must be a positive integer.', 'BAD_REQUEST');
  }
  if (!Number.isFinite(merged.maxAgeMs) || merged.maxAgeMs <= 0) {
    throw coded('maxAgeMs must be a positive number.', 'BAD_REQUEST');
  }
  return merged;
}

function makePoolEntryId(): string {
  return `wt_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function makePoolHandle(): string {
  return `p-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function handleFromBranch(branch: string): string {
  const leaf = branch.split('/').pop() ?? '';
  return /^[a-z][a-z0-9-]{0,23}$/.test(leaf) ? leaf : 'pool';
}

function isPoolPreparedBranch(repositoryKey: string, branch: string): boolean {
  const poolTeamHash = createHash('sha256').update(`pool:${repositoryKey}`).digest('hex').slice(0, 8);
  return branch.startsWith(`agentic-os/${poolTeamHash}/p-`);
}

/**
 * Bounded, durable worktree preparation pool built directly atop `WorktreeService` and `LatticeDb` (`worktree_pool_entries`).
 * Preserves every existing `WorktreeService` safeguard untouched: byte-exact dirty `snapshot()`, `hunks.ts` selective
 * three-way integration, `unsafePath()` rejections, `discard()` dirty-worktree protection, and own-source `node_modules`
 * junction handling.
 */
export class WorktreePrepPool implements WorktreePoolClaimAdapter {
  readonly limits: WorktreePoolLimits;
  private readonly defaultBaseRef: string;
  private readonly now: () => Date;
  private readonly repositories = new Map<string, string>();
  private readonly resolveRepositoryRootFn?: (repositoryKey: string) => string | undefined;

  private activePrepCount = 0;
  private readonly preparation = new AbortController();
  private get stopRequested() { return this.preparation.signal.aborted; }
  stopPreparing(): void { this.preparation.abort(); }

  private readonly prepWaiters: Array<() => void> = [];
  private readonly warmingByRepo = new Map<string, Promise<WarmPoolResult>>();
  private markedSqliteOnly = false;

  constructor(
    private readonly db: LatticeDb,
    private readonly worktrees: WorktreeService,
    options: WorktreePrepPoolOptions = {},
  ) {
    this.limits = normalizeLimits(options.limits);
    this.defaultBaseRef = options.defaultBaseRef?.trim() || 'HEAD';
    this.now = options.now ?? (() => new Date());
    this.resolveRepositoryRootFn = options.resolveRepositoryRoot;
    if (options.repositories) {
      for (const [key, root] of Object.entries(options.repositories)) {
        this.registerRepository(key, root);
      }
    }
  }

  /** Associates a logical `repositoryKey` with its local repository root folder. */
  registerRepository(repositoryKey: string, projectRoot: string): void {
    const key = repositoryKey.trim();
    const root = projectRoot.trim();
    if (!key) throw coded('repositoryKey must be non-empty.', 'BAD_REQUEST');
    if (!root) throw coded('projectRoot must be non-empty.', 'BAD_REQUEST');
    this.repositories.set(key, path.resolve(root));
  }

  /** Returns all currently registered repositories. */
  registeredRepositories(): ReadonlyArray<{ readonly repositoryKey: string; readonly projectRoot: string }> {
    return [...this.repositories.entries()].map(([repositoryKey, projectRoot]) => ({ repositoryKey, projectRoot }));
  }

  /** Resolves a registered `repositoryKey` matching `projectRoot` (case-insensitive normalized path match). */
  findRepositoryKeyForRoot(projectRoot: string): string | undefined {
    const target = path.resolve(projectRoot).toLowerCase();
    for (const [key, root] of this.repositories.entries()) {
      if (path.resolve(root).toLowerCase() === target) return key;
    }
    return undefined;
  }

  /** Updates a pool entry's recorded `base_commit_sha` after a refresh or integration. */
  updateEntryBaseCommit(entryId: string, baseCommitSha: string): void {
    this.db.transaction((raw) => {
      raw.prepare(
        'UPDATE worktree_pool_entries SET base_commit_sha = ?, updated_at = ? WHERE id = ?',
      ).run(baseCommitSha, this.nowIso(), entryId);
    });
  }

  /** Verifies no OTHER active (non-archived) pool entry already owns `targetPath` before moving on disk. */
  assertCanAdoptPath(entryId: string, targetPath: string): void {
    const normalized = path.resolve(targetPath).toLowerCase();
    const rows = this.db.rawDb
      .prepare("SELECT id, worktree_path, pool_state FROM worktree_pool_entries WHERE id != ? AND pool_state != 'archived'")
      .all(entryId) as Array<{ id: string; worktree_path: string; pool_state: string }>;
    const conflict = rows.find((r) => path.resolve(r.worktree_path).toLowerCase() === normalized);
    if (conflict) {
      throw coded(`Target worktree path is already tracked by active pool entry "${conflict.id}" (${conflict.pool_state}).`, 'CONFLICT');
    }
  }

  /** Updates a claimed pool entry's canonical `worktree_path` & `branch` after adoption on disk. */
  updateEntryLocation(
    entryId: string,
    location: {
      readonly worktreePath: string;
      readonly branch: string;
      readonly baseCommitSha?: string;
      readonly expectedOwnerSessionId?: string;
    },
  ): WorktreePoolEntry {
    const ts = this.nowIso();
    return this.db.transaction((raw) => {
      const currentRow = raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(entryId) as PoolEntryRow | undefined;
      if (!currentRow) throw coded(`Worktree pool entry "${entryId}" not found.`, 'NOT_FOUND');
      const current = rowToEntry(currentRow);
      if (current.poolState !== 'claimed') {
        throw coded(`Cannot update worktree location for "${entryId}" in state "${current.poolState}".`, 'CONFLICT');
      }
      if (location.expectedOwnerSessionId !== undefined && current.ownerSessionId !== location.expectedOwnerSessionId) {
        throw coded(`Owner session mismatch for worktree "${entryId}".`, 'FORBIDDEN');
      }
      const normalized = path.resolve(location.worktreePath).toLowerCase();
      const others = raw
        .prepare('SELECT id, worktree_path, pool_state FROM worktree_pool_entries WHERE id != ?')
        .all(entryId) as Array<{ id: string; worktree_path: string; pool_state: string }>;
      for (const other of others) {
        const exactMatch = other.worktree_path === location.worktreePath;
        const ciMatch = path.resolve(other.worktree_path).toLowerCase() === normalized;
        if (!exactMatch && !ciMatch) continue;
        if (other.pool_state !== 'archived') {
          throw coded(`Target worktree path is already tracked by active pool entry "${other.id}" (${other.pool_state}).`, 'CONFLICT');
        }
        if (exactMatch) {
          raw.prepare('UPDATE worktree_pool_entries SET worktree_path = ?, updated_at = ? WHERE id = ?')
            .run(`__archived__:${other.id}:${other.worktree_path}`, ts, other.id);
        }
      }
      if (location.baseCommitSha !== undefined) {
        raw.prepare(
          'UPDATE worktree_pool_entries SET worktree_path = ?, branch = ?, base_commit_sha = ?, updated_at = ? WHERE id = ?',
        ).run(location.worktreePath, location.branch, location.baseCommitSha, ts, entryId);
      } else {
        raw.prepare(
          'UPDATE worktree_pool_entries SET worktree_path = ?, branch = ?, updated_at = ? WHERE id = ?',
        ).run(location.worktreePath, location.branch, ts, entryId);
      }
      return rowToEntry(raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(entryId) as unknown as PoolEntryRow);
    });
  }

  /** Read-only lookup for an active owned entry matching `(repositoryKey, ownerSessionId)`. */
  findOwnedEntry(repositoryKey: string, ownerSessionId: string): WorktreePoolEntry | undefined {
    const row = this.db.rawDb
      .prepare(
        `SELECT * FROM worktree_pool_entries
         WHERE repository_key = ? AND owner_session_id = ? AND pool_state IN ('claimed', 'dirty', 'integrating')
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(repositoryKey, ownerSessionId) as PoolEntryRow | undefined;
    return row ? rowToEntry(row) : undefined;
  }

  /** Read-only lookup for non-archived pool entries whose `worktree_path` matches `worktreePath` (including `'broken'`). */
  findActiveEntriesAtPath(worktreePath: string): WorktreePoolEntry[] {
    const normalized = path.resolve(worktreePath).toLowerCase();
    const rows = this.db.rawDb
      .prepare("SELECT * FROM worktree_pool_entries WHERE pool_state != 'archived'")
      .all() as unknown as PoolEntryRow[];
    return rows
      .filter((r) => path.resolve(r.worktree_path).toLowerCase() === normalized)
      .map(rowToEntry);
  }

  /** Read-only check for unowned pending or recovery records in SQLite (zero filesystem I/O). */
  hasUnownedPendingEntries(): boolean {
    const row = this.db.rawDb
      .prepare(
        `SELECT 1 AS found FROM worktree_pool_entries
         WHERE pool_state IN ('preparing', 'prepared', 'refreshing', 'broken', 'dirty')
           AND owner_agent_id IS NULL
           AND owner_session_id IS NULL
         LIMIT 1`,
      )
      .get() as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  /** Safely cleans up ONLY a freshly claimed pool entry whose owner, path, and optional branch still match; never discards dirty work or another active row's path. */
  async safeDiscardFreshClaim(
    entryId: string,
    expectedOwnerSessionId: string,
    expectedPoolPath: string,
    expectedBranch?: string,
  ): Promise<void> {
    const row = this.getRow(entryId);
    if (!row) return;
    const entry = rowToEntry(row);
    if (entry.poolState !== 'claimed') return;
    if (entry.ownerSessionId !== expectedOwnerSessionId) return;
    if (path.resolve(entry.worktreePath).toLowerCase() !== path.resolve(expectedPoolPath).toLowerCase()) return;
    if (expectedBranch !== undefined && entry.branch !== expectedBranch) return;
    if (this.hasActiveRowAtPath(entryId, entry.worktreePath)) return;
    await this.archiveEntry(entryId);
  }

  private resolveProjectRootOptional(repositoryKey: string): string | undefined {
    try { return this.resolveProjectRoot(repositoryKey); } catch { return undefined; }
  }

  /** Verifies a worktree on disk belongs to the pool entry's recorded git repository before any destructive action. */
  private async verifyEntryRepositoryIdentity(entry: WorktreePoolEntry, wt: AgentWorktree): Promise<boolean> {
    if (wt.branch !== entry.branch) return false;
    const expectedRoot = this.resolveProjectRootOptional(entry.repositoryKey);
    if (expectedRoot) {
      if (!this.worktrees.isAgentWorktree(entry.worktreePath, expectedRoot)) return false;
      const expectedAvail = await this.worktrees.available(expectedRoot);
      const wtCommon = await this.worktrees.repoCommonDir(entry.worktreePath);
      if (!expectedAvail.ok || !wtCommon) return false;
      return path.resolve(expectedAvail.common).toLowerCase() === path.resolve(wtCommon).toLowerCase();
    }
    return this.worktrees.isAgentWorktree(entry.worktreePath, wt.repoTop);
  }

  private hasActiveRowAtPath(excludeId: string, worktreePath: string): boolean {
    const normalized = path.resolve(worktreePath).toLowerCase();
    const rows = this.db.rawDb
      .prepare("SELECT id, worktree_path FROM worktree_pool_entries WHERE id != ? AND pool_state != 'archived'")
      .all(excludeId) as Array<{ id: string; worktree_path: string }>;
    return rows.some((r) => path.resolve(r.worktree_path).toLowerCase() === normalized);
  }

  /** Marks a pool entry `archived` when `WorktreeService.discard()` removes its worktree on disk. */
  markWorktreeDiscarded(rec: { path: string; branch: string }): void {
    const targetPath = path.resolve(rec.path).toLowerCase();
    const rows = this.db.rawDb
      .prepare("SELECT id, worktree_path, branch FROM worktree_pool_entries WHERE pool_state != 'archived'")
      .all() as Array<{ id: string; worktree_path: string; branch: string }>;
    const match = rows.find((r) => path.resolve(r.worktree_path).toLowerCase() === targetPath && r.branch === rec.branch);
    if (!match) return;
    this.db.transaction((raw) => {
      raw.prepare(
        "UPDATE worktree_pool_entries SET pool_state = 'archived', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?",
      ).run(this.nowIso(), match.id);
    });
  }

  private resolveProjectRoot(repositoryKey: string): string {
    const key = repositoryKey.trim();
    const registered = this.repositories.get(key) ?? this.resolveRepositoryRootFn?.(key);
    if (registered) return path.resolve(registered);
    if (path.isAbsolute(key) && fs.existsSync(key)) return path.resolve(key);
    throw coded(`No repository root registered for repositoryKey "${key}".`, 'NOT_FOUND');
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private async withPrepSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activePrepCount >= this.limits.maxConcurrentPrep) {
      await new Promise<void>((resolve) => {
        this.prepWaiters.push(resolve);
      });
    }
    this.activePrepCount += 1;
    try {
      return await fn();
    } finally {
      this.activePrepCount -= 1;
      const next = this.prepWaiters.shift();
      if (next) next();
    }
  }

  private getRow(entryId: string): PoolEntryRow | undefined {
    return this.db.rawDb.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(entryId) as PoolEntryRow | undefined;
  }

  getEntry(entryId: string): WorktreePoolEntry | undefined {
    const row = this.getRow(entryId);
    return row ? rowToEntry(row) : undefined;
  }

  private countPreparedBudget(repositoryKey: string): { repoCount: number; totalCount: number } {
    const repoRow = this.db.rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM worktree_pool_entries WHERE repository_key = ? AND pool_state IN ('preparing', 'prepared', 'refreshing')")
      .get(repositoryKey) as { cnt: number };
    const totalRow = this.db.rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM worktree_pool_entries WHERE pool_state IN ('preparing', 'prepared', 'refreshing')")
      .get() as { cnt: number };
    return { repoCount: Number(repoRow.cnt), totalCount: Number(totalRow.cnt) };
  }

  private isExpired(entry: WorktreePoolEntry, nowMs: number): boolean {
    const anchorIso = entry.refreshedAt ?? entry.createdAt;
    const anchorMs = Date.parse(anchorIso);
    if (!Number.isFinite(anchorMs)) return false;
    return nowMs - anchorMs >= this.limits.maxAgeMs;
  }

  /**
   * Evicts idle `prepared` entries whose age exceeds `limits.maxAgeMs`.
   * NEVER touches `claimed`, `dirty`, `integrating`, `preparing`, or `refreshing` entries.
   */
  async evictStalePrepared(repositoryKey?: string): Promise<string[]> {
    const nowMs = this.now().getTime();
    const rows = (repositoryKey
      ? this.db.rawDb.prepare("SELECT * FROM worktree_pool_entries WHERE repository_key = ? AND pool_state = 'prepared' ORDER BY created_at ASC").all(repositoryKey)
      : this.db.rawDb.prepare("SELECT * FROM worktree_pool_entries WHERE pool_state = 'prepared' ORDER BY created_at ASC").all()) as unknown as PoolEntryRow[];

    const evicted: string[] = [];
    for (const row of rows) {
      const entry = rowToEntry(row);
      if (!this.isExpired(entry, nowMs)) continue;
      // Atomically fence the idle entry before touching the filesystem so a concurrent claim cannot race eviction.
      const fenced = this.db.transaction((raw) => {
        const res = raw.prepare(
          "UPDATE worktree_pool_entries SET pool_state = 'refreshing', updated_at = ? WHERE id = ? AND pool_state = 'prepared' AND owner_agent_id IS NULL AND owner_session_id IS NULL",
        ).run(this.nowIso(), entry.id);
        return Number(res.changes) === 1;
      });
      if (!fenced) continue;

      const discard = await this.discardIdle(entry);
      const ts = this.nowIso();
      if (discard.outcome === 'removed' || discard.outcome === 'missing') {
        this.db.transaction((raw) => {
          raw.prepare(
            "UPDATE worktree_pool_entries SET pool_state = 'archived', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?",
          ).run(ts, entry.id);
        });
        evicted.push(entry.id);
      } else {
        // Worktree had unexpected uncommitted changes on disk: preserve it as dirty, never delete agent/user work.
        this.db.transaction((raw) => {
          raw.prepare(
            "UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?",
          ).run(ts, entry.id);
        });
      }
    }
    return evicted;
  }

  /**
   * Prepares up to `count` (default `maxPreparedPerRepo`) idle worktrees for a repository while strictly enforcing
   * `maxPreparedPerRepo`, `maxTotalPrepared`, `maxConcurrentPrep`, and `maxAgeMs` eviction.
   */
  async warmPool(request: WarmPoolRequest): Promise<WarmPoolResult> {
    const repositoryKey = request.repositoryKey.trim();
    if (!repositoryKey) throw coded('repositoryKey must be non-empty.', 'BAD_REQUEST');
    if (request.projectRoot) this.registerRepository(repositoryKey, request.projectRoot);
    const projectRoot = this.resolveProjectRoot(repositoryKey);
    const baseRef = request.baseRef?.trim() || this.defaultBaseRef;
    const requestedCount = request.count ?? this.limits.maxPreparedPerRepo;
    if (!Number.isInteger(requestedCount) || requestedCount < 0) {
      throw coded('warmPool count must be a non-negative integer.', 'BAD_REQUEST');
    }

    const evicted = await this.evictStalePrepared();
    if (requestedCount === 0 || this.stopRequested) {
      return { repositoryKey, prepared: [], skippedDueToBounds: 0, evicted };
    }

    // Verify repository is worktree-capable up front and compute exact target { path, branch } BEFORE inserting SQLite rows
    // so even a crash mid-warmPool is tracked durably in SQLite (zero directory-regex scanning needed).
    const avail = await this.worktrees.available(projectRoot);
    if (!avail.ok) {
      throw coded(avail.reason, 'UNSUPPORTED');
    }

    // Reserve slots up front inside a transaction so concurrent warmPool calls cannot exceed bounds.
    const reservedSlots: Array<{ id: string; handle: string; worktreePath: string; branch: string }> = [];
    let skippedDueToBounds = 0;

    for (let i = 0; i < requestedCount && !this.stopRequested; i++) {
      const handle = makePoolHandle();
      const planned = await this.worktrees.locate({
        projectRoot,
        teamKey: `pool:${repositoryKey}`,
        handle,
      });
      if (!planned) {
        throw coded('Repository is not worktree-capable.', 'UNSUPPORTED');
      }
      const reserved = this.db.transaction((raw) => {
        const { repoCount, totalCount } = this.countPreparedBudget(repositoryKey);
        if (repoCount >= this.limits.maxPreparedPerRepo || totalCount >= this.limits.maxTotalPrepared) {
          return undefined;
        }
        const id = makePoolEntryId();
        const ts = this.nowIso();
        // A2 downgrade marker: mark SQLite-only feature durably BEFORE inserting into worktree_pool_entries.
        if (!this.markedSqliteOnly) {
          this.db.markSqliteOnlyFeature('worktree_pool');
        }
        raw.prepare(
          `INSERT INTO worktree_pool_entries (
            id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
            owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'preparing', NULL, NULL, ?, NULL, ?, ?)`,
        ).run(id, repositoryKey, planned.path, planned.branch, '0'.repeat(40), baseRef, ts, ts);
        return { id, handle, worktreePath: planned.path, branch: planned.branch };
      });
      if (!reserved) {
        skippedDueToBounds += 1;
        continue;
      }
      this.markedSqliteOnly = true;
      reservedSlots.push(reserved);
    }

    const prepared: WorktreePoolEntry[] = [];
    const prepErrors: Error[] = [];

    const results = await Promise.allSettled(reservedSlots.map((slot) => this.withPrepSlot(async () => {
      if (this.stopRequested) {
        // A queued reservation has never entered ensure. No directory or branch to remove.
        this.db.rawDb.prepare(`UPDATE worktree_pool_entries SET pool_state = 'archived', updated_at = ?
          WHERE id = ? AND pool_state = 'preparing' AND owner_agent_id IS NULL AND owner_session_id IS NULL`).run(this.nowIso(), slot.id);
        return;
      }
      try {
        const wt = await this.worktrees.ensure({
          projectRoot,
          teamKey: `pool:${repositoryKey}`,
          handle: slot.handle,
        }, { bypassPool: true, signal: this.preparation.signal });
        const ts = this.nowIso();
        const entry = this.db.transaction((raw) => {
          raw.prepare(
            `UPDATE worktree_pool_entries
             SET worktree_path = ?, branch = ?, base_commit_sha = ?, pool_state = 'prepared', updated_at = ?
             WHERE id = ? AND pool_state = 'preparing'`,
          ).run(wt.path, wt.branch, wt.base, ts, slot.id);
          return rowToEntry(raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(slot.id) as unknown as PoolEntryRow);
        });
        prepared.push(entry);
      } catch (err) {
        const ts = this.nowIso();
        if (this.stopRequested && err === this.preparation.signal.reason) {
          this.db.rawDb.prepare(`UPDATE worktree_pool_entries SET pool_state = 'archived', updated_at = ?
            WHERE id = ? AND pool_state = 'preparing' AND owner_agent_id IS NULL AND owner_session_id IS NULL`).run(ts, slot.id);
          return;
        }
        this.db.transaction((raw) => {
          raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken', updated_at = ? WHERE id = ?").run(ts, slot.id);
        });
        prepErrors.push(err instanceof Error ? err : new Error(String(err)));
      }
    })));

    for (const result of results) if (result.status === 'rejected') throw result.reason;
    if (prepErrors.length && prepared.length === 0) {
      throw prepErrors[0]!;
    }
    return { repositoryKey, prepared, skippedDueToBounds, evicted };
  }

  /**
   * Maintains 1 idle prepared worktree for a bound git repository (when the folder is worktree-capable).
   * Non-git folders are skipped cleanly without error; concurrent calls for the same repository coalesce.
   */
  async ensureOnePrepared(repositoryKey: string, projectRoot?: string): Promise<WarmPoolResult> {
    const key = repositoryKey.trim();
    if (!key) throw coded('repositoryKey must be non-empty.', 'BAD_REQUEST');
    if (projectRoot) this.registerRepository(key, projectRoot);
    const existing = this.warmingByRepo.get(key);
    if (existing) return existing;

    const job = (async (): Promise<WarmPoolResult> => {
      const root = this.resolveProjectRoot(key);
      const avail = await this.worktrees.available(root);
      if (!avail.ok) {
        return { repositoryKey: key, prepared: [], skippedDueToBounds: 0, evicted: [] };
      }
      const { repoCount } = this.countPreparedBudget(key);
      if (repoCount >= 1) {
        return { repositoryKey: key, prepared: [], skippedDueToBounds: 0, evicted: [] };
      }
      return this.warmPool({ repositoryKey: key, projectRoot: root, count: 1 });
    })();
    this.warmingByRepo.set(key, job);
    try {
      return await job;
    } finally {
      if (this.warmingByRepo.get(key) === job) this.warmingByRepo.delete(key);
    }
  }

  /**
   * Claims an existing active claim for `(repositoryKey, ownerSessionId)` or atomically claims an idle `prepared`
   * worktree (`prepared -> claimed`). Returns `undefined` on a pool miss (never prepares on demand so callers can
   * fall back to direct `WorktreeService.ensure()` creation).
   */
  async claimPreparedWorktree(request: WorktreePoolClaimRequest): Promise<(WorktreePoolClaimResult & { readonly alreadyOwned?: boolean }) | undefined> {
    const repositoryKey = request.repositoryKey.trim();
    const ownerAgentId = request.ownerAgentId.trim();
    const ownerSessionId = request.ownerSessionId.trim();
    if (!repositoryKey || !ownerAgentId || !ownerSessionId) {
      throw coded('claimPreparedWorktree requires repositoryKey, ownerAgentId, and ownerSessionId.', 'BAD_REQUEST');
    }

    // Retry idempotency: if this owner already holds an intact claimed worktree for this repo, return it.
    const existingRow = this.db.rawDb
      .prepare(
        `SELECT * FROM worktree_pool_entries
         WHERE repository_key = ? AND owner_session_id = ? AND pool_state IN ('claimed', 'dirty', 'integrating')
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(repositoryKey, ownerSessionId) as PoolEntryRow | undefined;
    if (existingRow) {
      const existingEntry = rowToEntry(existingRow);
      const described = fs.existsSync(path.join(existingEntry.worktreePath, '.git'))
        ? this.worktrees.describe(existingEntry.worktreePath)
        : undefined;
      if (described && described.branch === existingEntry.branch) {
        return {
          entryId: existingEntry.id,
          worktreePath: existingEntry.worktreePath,
          branch: existingEntry.branch,
          baseCommitSha: described.base,
          fromPreparedPool: true,
          alreadyOwned: true,
        };
      }
    }

    const baseRef = request.baseRef?.trim();
    const nowMs = this.now().getTime();

    while (true) {
      const claimed = this.db.transaction((raw) => {
        const candidate = (baseRef
          ? raw.prepare(
            `SELECT * FROM worktree_pool_entries
             WHERE repository_key = ? AND base_ref = ? AND pool_state = 'prepared'
               AND owner_agent_id IS NULL AND owner_session_id IS NULL
             ORDER BY COALESCE(refreshed_at, created_at) DESC, created_at DESC
             LIMIT 1`,
          ).get(repositoryKey, baseRef)
          : raw.prepare(
            `SELECT * FROM worktree_pool_entries
             WHERE repository_key = ? AND pool_state = 'prepared'
               AND owner_agent_id IS NULL AND owner_session_id IS NULL
             ORDER BY COALESCE(refreshed_at, created_at) DESC, created_at DESC
             LIMIT 1`,
          ).get(repositoryKey)) as PoolEntryRow | undefined;

        if (!candidate) return undefined;

        const ts = this.nowIso();
        const res = raw.prepare(
          `UPDATE worktree_pool_entries
           SET pool_state = 'claimed', owner_agent_id = ?, owner_session_id = ?, updated_at = ?
           WHERE id = ? AND pool_state = 'prepared' AND owner_agent_id IS NULL AND owner_session_id IS NULL`,
        ).run(ownerAgentId, ownerSessionId, ts, candidate.id);

        if (Number(res.changes) !== 1) return undefined;
        return rowToEntry(raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(candidate.id) as unknown as PoolEntryRow);
      });

      if (!claimed) return undefined;

      const described = fs.existsSync(path.join(claimed.worktreePath, '.git'))
        ? this.worktrees.describe(claimed.worktreePath)
        : undefined;
      if (!described || described.branch !== claimed.branch) {
        this.db.transaction((raw) => {
          raw.prepare(
            "UPDATE worktree_pool_entries SET pool_state = 'broken', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?",
          ).run(this.nowIso(), claimed.id);
        });
        continue;
      }

      if (this.isExpired(claimed, nowMs)) {
        const discard = await this.discardOrKeep(claimed);
        this.db.transaction((raw) => {
          const nextState: WorktreePoolState = discard.outcome === 'kept' ? 'dirty' : 'archived';
          raw.prepare(
            'UPDATE worktree_pool_entries SET pool_state = ?, owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?',
          ).run(nextState, this.nowIso(), claimed.id);
        });
        continue;
      }

      return {
        entryId: claimed.id,
        worktreePath: claimed.worktreePath,
        branch: claimed.branch,
        baseCommitSha: described.base,
        fromPreparedPool: true,
      };
    }
  }

  /**
   * Atomically claims an idle `prepared` worktree for a single owner (`prepared -> claimed`), or prepares a dedicated
   * worktree on demand if the pool has no ready entry. Two concurrent callers can NEVER claim the same worktree.
   */
  async claimWorktree(request: WorktreePoolClaimRequest): Promise<WorktreePoolClaimResult> {
    const repositoryKey = request.repositoryKey.trim();
    const ownerAgentId = request.ownerAgentId.trim();
    const ownerSessionId = request.ownerSessionId.trim();
    if (!repositoryKey || !ownerAgentId || !ownerSessionId) {
      throw coded('claimWorktree requires repositoryKey, ownerAgentId, and ownerSessionId.', 'BAD_REQUEST');
    }
    const baseRef = request.baseRef?.trim();
    const nowMs = this.now().getTime();

    while (true) {
      const claimed = this.db.transaction((raw) => {
        const candidate = (baseRef
          ? raw.prepare(
            `SELECT * FROM worktree_pool_entries
             WHERE repository_key = ? AND base_ref = ? AND pool_state = 'prepared'
               AND owner_agent_id IS NULL AND owner_session_id IS NULL
             ORDER BY COALESCE(refreshed_at, created_at) DESC, created_at DESC
             LIMIT 1`,
          ).get(repositoryKey, baseRef)
          : raw.prepare(
            `SELECT * FROM worktree_pool_entries
             WHERE repository_key = ? AND pool_state = 'prepared'
               AND owner_agent_id IS NULL AND owner_session_id IS NULL
             ORDER BY COALESCE(refreshed_at, created_at) DESC, created_at DESC
             LIMIT 1`,
          ).get(repositoryKey)) as PoolEntryRow | undefined;

        if (!candidate) return undefined;

        const ts = this.nowIso();
        const res = raw.prepare(
          `UPDATE worktree_pool_entries
           SET pool_state = 'claimed', owner_agent_id = ?, owner_session_id = ?, updated_at = ?
           WHERE id = ? AND pool_state = 'prepared' AND owner_agent_id IS NULL AND owner_session_id IS NULL`,
        ).run(ownerAgentId, ownerSessionId, ts, candidate.id);

        if (Number(res.changes) !== 1) return undefined;
        return rowToEntry(raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(candidate.id) as unknown as PoolEntryRow);
      });

      if (!claimed) break;

      // Verify on-disk health & freshness before handing the worktree to the writer.
      const described = fs.existsSync(path.join(claimed.worktreePath, '.git'))
        ? this.worktrees.describe(claimed.worktreePath)
        : undefined;
      if (!described || described.branch !== claimed.branch) {
        this.db.transaction((raw) => {
          raw.prepare(
            "UPDATE worktree_pool_entries SET pool_state = 'broken', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?",
          ).run(this.nowIso(), claimed.id);
        });
        continue;
      }

      if (this.isExpired(claimed, nowMs)) {
        // Retire expired entry safely and continue searching / prepare fresh.
        const discard = await this.discardOrKeep(claimed);
        this.db.transaction((raw) => {
          const nextState: WorktreePoolState = discard.outcome === 'kept' ? 'dirty' : 'archived';
          raw.prepare(
            'UPDATE worktree_pool_entries SET pool_state = ?, owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?',
          ).run(nextState, this.nowIso(), claimed.id);
        });
        continue;
      }

      return {
        entryId: claimed.id,
        worktreePath: claimed.worktreePath,
        branch: claimed.branch,
        baseCommitSha: described.base,
        fromPreparedPool: true,
      };
    }

    // Pool miss: prepare a dedicated worktree directly for this single owner, bounded by maxConcurrentPrep.
    const projectRoot = this.resolveProjectRoot(repositoryKey);
    const effectiveBaseRef = baseRef || this.defaultBaseRef;
    const entryId = makePoolEntryId();
    const handle = makePoolHandle();

    return this.withPrepSlot(async () => {
      const wt = await this.worktrees.ensure({
        projectRoot,
        teamKey: `pool:${repositoryKey}`,
        handle,
      }, { bypassPool: true });
      const ts = this.nowIso();
      this.db.transaction((raw) => {
        // A2 downgrade marker: mark SQLite-only feature durably BEFORE inserting into worktree_pool_entries.
        if (!this.markedSqliteOnly) {
          this.db.markSqliteOnlyFeature('worktree_pool');
        }
        raw.prepare(
          `INSERT INTO worktree_pool_entries (
            id, repository_key, worktree_path, branch, base_commit_sha, pool_state,
            owner_agent_id, owner_session_id, base_ref, refreshed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?, ?, NULL, ?, ?)`,
        ).run(entryId, repositoryKey, wt.path, wt.branch, wt.base, ownerAgentId, ownerSessionId, effectiveBaseRef, ts, ts);
      });
      this.markedSqliteOnly = true;
      return {
        entryId,
        worktreePath: wt.path,
        branch: wt.branch,
        baseCommitSha: wt.base,
        fromPreparedPool: false,
      };
    });
  }

  /**
   * Releases a claimed worktree. When `options.archive` is true, archives via `WorktreeService.discard()` (refusing to
   * delete uncommitted work). When `options.archive` is false/omitted, returns a clean worktree to `prepared` if pool
   * bounds permit (otherwise archives it cleanly); a modified worktree is kept as `dirty` and never recycled.
   */
  async releaseWorktree(entryId: string, options?: { readonly archive?: boolean }): Promise<void> {
    const row = this.getRow(entryId);
    if (!row) throw coded(`Worktree pool entry "${entryId}" not found.`, 'NOT_FOUND');
    const entry = rowToEntry(row);

    if (entry.poolState === 'archived') return;

    if (options?.archive) {
      const res = await this.archiveEntry(entryId);
      if (!res.archived) {
        throw coded(res.detail ?? `Worktree "${entryId}" has uncommitted changes and was kept on disk.`, 'CONFLICT');
      }
      return;
    }

    if (!ACTIVE_WRITER_STATES.has(entry.poolState)) {
      throw coded(`Cannot release worktree "${entryId}" from state "${entry.poolState}".`, 'CONFLICT');
    }

    const wt = fs.existsSync(path.join(entry.worktreePath, '.git'))
      ? this.worktrees.describe(entry.worktreePath)
      : undefined;
    if (!wt || wt.branch !== entry.branch) {
      this.db.transaction((raw) => {
        raw.prepare(
          "UPDATE worktree_pool_entries SET pool_state = 'broken', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?",
        ).run(this.nowIso(), entryId);
      });
      return;
    }

    if (!await this.worktrees.untouched(wt)) {
      // Never return a dirty worktree to the prepared pool.
      this.db.transaction((raw) => {
        raw.prepare(
          "UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?",
        ).run(this.nowIso(), entryId);
      });
      return;
    }

    // Clean worktree: recycle into prepared pool ONLY if it still uses a pool-managed branch and fits within strict
    // bounds; adopted canonical teammate branches are archived cleanly rather than left under a teammate path as idle.
    const canRecycle = isPoolPreparedBranch(entry.repositoryKey, entry.branch);
    const recycled = canRecycle && this.db.transaction((raw) => {
      const { repoCount, totalCount } = this.countPreparedBudget(entry.repositoryKey);
      if (repoCount >= this.limits.maxPreparedPerRepo || totalCount >= this.limits.maxTotalPrepared) {
        return false;
      }
      raw.prepare(
        `UPDATE worktree_pool_entries
         SET pool_state = 'prepared', base_commit_sha = ?, owner_agent_id = NULL, owner_session_id = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(wt.base, this.nowIso(), entryId);
      return true;
    });

    if (!recycled) {
      await this.archiveEntry(entryId);
    }
  }

  /**
   * Asynchronously refreshes ONLY idle `prepared` worktrees against the repository's current working state, updating
   * `base_commit_sha` and `refreshed_at`. Active writers (`claimed`, `dirty`, `integrating`) are strictly untouched.
   */
  async refreshBaseRefAsync(options: RefreshBaseRefOptions = {}): Promise<RefreshBaseRefResult> {
    const repositoryKey = options.repositoryKey?.trim();
    const baseRef = options.baseRef?.trim();
    const evicted = await this.evictStalePrepared(repositoryKey);

    const allRows = (repositoryKey
      ? this.db.rawDb.prepare('SELECT * FROM worktree_pool_entries WHERE repository_key = ? ORDER BY created_at ASC').all(repositoryKey)
      : this.db.rawDb.prepare('SELECT * FROM worktree_pool_entries ORDER BY created_at ASC').all()) as unknown as PoolEntryRow[];

    let skippedNonIdle = 0;
    const candidates: WorktreePoolEntry[] = [];
    for (const row of allRows) {
      const entry = rowToEntry(row);
      if (baseRef && entry.baseRef !== baseRef) continue;
      if (entry.poolState !== 'prepared') {
        if (ACTIVE_WRITER_STATES.has(entry.poolState) || entry.poolState === 'preparing' || entry.poolState === 'refreshing') {
          skippedNonIdle += 1;
        }
        continue;
      }
      candidates.push(entry);
    }

    const refreshed: WorktreePoolEntry[] = [];
    const markedDirty: string[] = [];
    const markedBroken: string[] = [];

    await Promise.all(candidates.map((candidate) => this.withPrepSlot(async () => {
      // Atomically fence prepared -> refreshing so an active writer cannot claim mid-refresh.
      const fenced = this.db.transaction((raw) => {
        const res = raw.prepare(
          `UPDATE worktree_pool_entries
           SET pool_state = 'refreshing', updated_at = ?
           WHERE id = ? AND pool_state = 'prepared' AND owner_agent_id IS NULL AND owner_session_id IS NULL`,
        ).run(this.nowIso(), candidate.id);
        return Number(res.changes) === 1;
      });
      if (!fenced) {
        skippedNonIdle += 1;
        return;
      }

      try {
        const wt = fs.existsSync(path.join(candidate.worktreePath, '.git'))
          ? this.worktrees.describe(candidate.worktreePath)
          : undefined;
        if (!wt || wt.branch !== candidate.branch) {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken', updated_at = ? WHERE id = ?").run(this.nowIso(), candidate.id);
          });
          markedBroken.push(candidate.id);
          return;
        }

        // Refuse to overwrite an unexpectedly dirty worktree.
        if (!await this.worktrees.untouched(wt)) {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(this.nowIso(), candidate.id);
          });
          markedDirty.push(candidate.id);
          return;
        }

        const result = await this.worktrees.refresh(wt, handleFromBranch(wt.branch), true);
        if (result.conflicts > 0) {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken', updated_at = ? WHERE id = ?").run(this.nowIso(), candidate.id);
          });
          markedBroken.push(candidate.id);
          return;
        }

        const ts = this.nowIso();
        const updated = this.db.transaction((raw) => {
          raw.prepare(
            `UPDATE worktree_pool_entries
             SET pool_state = 'prepared', base_commit_sha = ?, refreshed_at = ?, updated_at = ?
             WHERE id = ? AND pool_state = 'refreshing'`,
          ).run(result.base, ts, ts, candidate.id);
          return rowToEntry(raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(candidate.id) as unknown as PoolEntryRow);
        });
        refreshed.push(updated);
      } catch {
        this.db.transaction((raw) => {
          raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken', updated_at = ? WHERE id = ?").run(this.nowIso(), candidate.id);
        });
        markedBroken.push(candidate.id);
      }
    })));

    return { refreshed, skippedNonIdle, evicted, markedDirty, markedBroken };
  }

  /** Marks an actively owned worktree as `dirty`. */
  markDirty(entryId: string, ownerSessionId?: string): WorktreePoolEntry {
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(entryId) as PoolEntryRow | undefined;
      if (!row) throw coded(`Worktree pool entry "${entryId}" not found.`, 'NOT_FOUND');
      const entry = rowToEntry(row);
      if (ownerSessionId !== undefined && entry.ownerSessionId !== ownerSessionId) {
        throw coded(`Owner session mismatch for worktree "${entryId}".`, 'FORBIDDEN');
      }
      if (!ACTIVE_WRITER_STATES.has(entry.poolState)) {
        throw coded(`Cannot mark worktree "${entryId}" dirty from state "${entry.poolState}".`, 'CONFLICT');
      }
      const ts = this.nowIso();
      raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(ts, entryId);
      return rowToEntry(raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(entryId) as unknown as PoolEntryRow);
    });
  }

  /** Marks an actively owned worktree as `integrating`. */
  markIntegrating(entryId: string, ownerSessionId?: string): WorktreePoolEntry {
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(entryId) as PoolEntryRow | undefined;
      if (!row) throw coded(`Worktree pool entry "${entryId}" not found.`, 'NOT_FOUND');
      const entry = rowToEntry(row);
      if (ownerSessionId !== undefined && entry.ownerSessionId !== ownerSessionId) {
        throw coded(`Owner session mismatch for worktree "${entryId}".`, 'FORBIDDEN');
      }
      if (!ACTIVE_WRITER_STATES.has(entry.poolState)) {
        throw coded(`Cannot mark worktree "${entryId}" integrating from state "${entry.poolState}".`, 'CONFLICT');
      }
      const ts = this.nowIso();
      raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'integrating', updated_at = ? WHERE id = ?").run(ts, entryId);
      return rowToEntry(raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(entryId) as unknown as PoolEntryRow);
    });
  }

  /**
   * Read-only archive safety guard: verifies zero live owner (`pool_state` not `'claimed'`, `'integrating'`,
   * `'preparing'`, or `'refreshing'`, and no `ownerAgentId`/`ownerSessionId`), refuses `'dirty'` entries, and checks
   * git dirty status cleanly on disk. NEVER deletes dirty unintegrated changes or agent/conversation/task/decision rows.
   */
  async canArchiveEntry(entryId: string): Promise<CanArchiveEntryResult> {
    const row = this.getRow(entryId);
    if (!row) {
      return { canArchive: false, reason: `Worktree pool entry "${entryId}" not found.` };
    }
    const entry = rowToEntry(row);
    if (entry.poolState === 'archived') {
      return { canArchive: false, reason: 'Worktree pool entry is already archived.' };
    }
    if (LIVE_ARCHIVE_BLOCKED_STATES.has(entry.poolState)) {
      return { canArchive: false, reason: `Worktree pool entry is in active state "${entry.poolState}" and cannot be archived.` };
    }
    if (entry.ownerAgentId || entry.ownerSessionId) {
      return { canArchive: false, reason: 'Worktree pool entry still has a live owner and cannot be archived.' };
    }
    if (entry.poolState === 'dirty') {
      return { canArchive: false, reason: 'Worktree pool entry is marked dirty with unintegrated changes.' };
    }
    if (entry.worktreePath.startsWith('__preparing__:')) {
      return { canArchive: true };
    }
    if (!fs.existsSync(path.join(entry.worktreePath, '.git'))) {
      return { canArchive: true };
    }
    const wt = this.worktrees.describe(entry.worktreePath);
    if (!wt || wt.branch !== entry.branch) {
      return { canArchive: false, reason: 'Worktree metadata does not match recorded branch; refusing to archive.' };
    }
    try {
      if (!await this.worktrees.untouched(wt)) {
        return { canArchive: false, reason: 'This working copy may have uncommitted changes or a new commit.' };
      }
      return { canArchive: true };
    } catch {
      return { canArchive: false, reason: 'Unable to verify clean git status for worktree.' };
    }
  }

  /**
   * Archives a pool entry by delegating removal strictly to `WorktreeService.discard()`.
   * Uncommitted files are NEVER deleted: if `discard()` reports `'kept'`, the entry remains preserved on disk.
   */
  async archiveEntry(entryId: string): Promise<ArchiveEntryResult> {
    const row = this.getRow(entryId);
    if (!row) throw coded(`Worktree pool entry "${entryId}" not found.`, 'NOT_FOUND');
    const entry = rowToEntry(row);
    if (entry.poolState === 'archived') {
      return { entry, archived: true, outcome: 'missing' };
    }

    const discard = entry.worktreePath.startsWith('__preparing__:')
      ? ({ outcome: 'missing' as const })
      : await this.worktrees.discard({ path: entry.worktreePath, branch: entry.branch });

    const ts = this.nowIso();
    if (discard.outcome === 'removed' || discard.outcome === 'missing') {
      const updated = this.db.transaction((raw) => {
        raw.prepare(
          "UPDATE worktree_pool_entries SET pool_state = 'archived', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?",
        ).run(ts, entryId);
        return rowToEntry(raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(entryId) as unknown as PoolEntryRow);
      });
      return { entry: updated, archived: true, outcome: discard.outcome };
    }

    const updated = this.db.transaction((raw) => {
      const nextState: WorktreePoolState = entry.poolState === 'claimed' || entry.poolState === 'prepared' ? 'dirty' : entry.poolState;
      raw.prepare('UPDATE worktree_pool_entries SET pool_state = ?, updated_at = ? WHERE id = ?').run(nextState, ts, entryId);
      return rowToEntry(raw.prepare('SELECT * FROM worktree_pool_entries WHERE id = ?').get(entryId) as unknown as PoolEntryRow);
    });
    return {
      entry: updated,
      archived: false,
      outcome: 'kept',
      ...(discard.detail ? { detail: discard.detail } : {}),
    };
  }

  private async discardIdle(entry: WorktreePoolEntry) {
    if (entry.worktreePath.startsWith('__preparing__:')) return { outcome: 'missing' as const };
    const rows = this.findActiveEntriesAtPath(entry.worktreePath);
    const current = rows[0];
    if (rows.length !== 1 || current?.id !== entry.id || current.poolState !== 'refreshing'
        || current.ownerAgentId || current.ownerSessionId || !isPoolPreparedBranch(entry.repositoryKey, entry.branch)) {
      return { outcome: 'kept' as const };
    }
    const wt = await this.worktrees.describeAsync(entry.worktreePath);
    if (wt && (wt.base !== entry.baseCommitSha || !await this.verifyEntryRepositoryIdentity(entry, wt))) return { outcome: 'kept' as const };
    return this.discardOrKeep(entry);
  }

  /** One copy that can't be removed (a file in use, Git refusing) must not stop the clean-up of the others. It is kept
   * for review, and the next start tries it again. */
  private async discardOrKeep(entry: Pick<WorktreePoolEntry, 'worktreePath' | 'branch'>) {
    try {
      return await this.worktrees.discard({ path: entry.worktreePath, branch: entry.branch });
    } catch (err) {
      console.warn(`[worktree-pool] could not remove ${entry.worktreePath}: ${(err as Error).message}`);
      return { outcome: 'kept' as const };
    }
  }

  /** A check that fails proves nothing, so the copy counts as touched. */
  private async untouched(wt: AgentWorktree): Promise<boolean> {
    try { return await this.worktrees.untouched(wt); } catch { return false; }
  }

  /** A spare nobody claimed, kept earlier because it could not be removed. discardIdle checks it all again. */
  private async retrySpare(entry: WorktreePoolEntry): Promise<boolean> {
    if (entry.poolState !== 'dirty' || !isPoolPreparedBranch(entry.repositoryKey, entry.branch)) return false;
    const move = (from: WorktreePoolState, to: WorktreePoolState) => Number(this.db.rawDb.prepare(`UPDATE worktree_pool_entries SET pool_state = ?, updated_at = ?
      WHERE id = ? AND pool_state = ? AND owner_agent_id IS NULL AND owner_session_id IS NULL`).run(to, this.nowIso(), entry.id, from).changes) === 1;
    if (!move('dirty', 'refreshing')) return false;
    const gone = (await this.discardIdle(entry)).outcome !== 'kept';
    move('refreshing', gone ? 'archived' : 'dirty');
    return gone;
  }

  /**
   * Finish each fenced removal before returning. Unstarted rows stay prepared for startup reconciliation.
   */
  async drainUnclaimedPrepared(outOfTime = () => false): Promise<WorktreePoolDrainReport> {
    if (this.warmingByRepo.size > 0) {
      await Promise.allSettled([...this.warmingByRepo.values()]);
    }
    const rows = this.db.rawDb
      .prepare("SELECT * FROM worktree_pool_entries WHERE pool_state = 'prepared' AND owner_agent_id IS NULL AND owner_session_id IS NULL ORDER BY created_at ASC")
      .all() as unknown as PoolEntryRow[];

    const removed: string[] = [];
    const keptDirty: string[] = [];
    const drainOne = async (row: PoolEntryRow) => {
      const entry = rowToEntry(row);
      const fenced = this.db.transaction((raw) => {
        const res = raw.prepare(
          "UPDATE worktree_pool_entries SET pool_state = 'refreshing', updated_at = ? WHERE id = ? AND pool_state = 'prepared' AND owner_agent_id IS NULL AND owner_session_id IS NULL",
        ).run(this.nowIso(), entry.id);
        return Number(res.changes) === 1;
      });
      if (!fenced) return;
      const discard = await this.discardIdle(entry);
      const ts = this.nowIso();
      if (discard.outcome === 'removed' || discard.outcome === 'missing') {
        this.db.transaction((raw) => {
          raw.prepare(
            "UPDATE worktree_pool_entries SET pool_state = 'archived', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?",
          ).run(ts, entry.id);
        });
        removed.push(entry.id);
      } else {
        this.db.transaction((raw) => {
          raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(ts, entry.id);
        });
        keptDirty.push(entry.id);
      }
    };
    // At most two different repositories per batch. A rejection must never release SQLite under the other removal.
    for (let i = 0; i < rows.length;) {
      if (outOfTime()) return { removed, keptDirty, deferred: rows.length - i };
      const first = rows[i++]!, next = rows[i];
      const batch = [first];
      if (next && first.repository_key !== next.repository_key
          && path.dirname(first.worktree_path).toLowerCase() !== path.dirname(next.worktree_path).toLowerCase()) {
        batch.push(next);
        i++;
      }
      const results = await Promise.allSettled(batch.map(drainOne));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }
    return { removed, keptDirty };
  }

  /** Retire metadata only. A missing .git, an inaccessible disk, a junction or a rollback guard proves nothing. */
  private async confirmedGone(entry: WorktreePoolEntry): Promise<boolean> {
    const dir = entry.worktreePath;
    if (!path.isAbsolute(dir) || this.hasActiveRowAtPath(entry.id, dir)) return false;
    try {
      const root = fs.realpathSync.native(this.worktrees.root);
      if (path.dirname(path.dirname(dir)).toLowerCase() !== root.toLowerCase()) return false;
      const parent = fs.lstatSync(path.dirname(dir), { throwIfNoEntry: false });
      if (parent && !parent.isDirectory()) return false;
      this.worktrees.assertNoUnresolvedMarker(dir);
      return !fs.lstatSync(dir, { throwIfNoEntry: false })
        && await this.worktrees.missingBranchSafe({ path: dir, branch: entry.branch })
        && !fs.lstatSync(dir, { throwIfNoEntry: false }) && !this.hasActiveRowAtPath(entry.id, dir);
    } catch { return false; }
  }

  /**
   * Reconciles durable SQLite pool entries against on-disk worktrees on startup after a crash or restart.
   * Strictly matches ONLY rows recorded in `worktree_pool_entries` (never scans directories by filename regex).
   * - Unowned `preparing` / `refreshing`: verifies repository identity and clean git state before removing -> `archived`,
   *   or marks `dirty`/`broken` without discarding if modified, owned, or mismatched.
   * - `integrating`: conservatively moves to `dirty` when present on disk (or `broken` if missing), never discarding writer work.
   * - Unowned `prepared`: verifies repository identity and clean git state, moves unexpectedly modified entries to `dirty`,
   *   evicts expired idle entries (and when `discardUnclaimedPrepared: true`, discards unclaimed idle prepared entries),
   *   marks missing or mismatched ones `broken`.
   * - `claimed` / `dirty` (or any row with `owner_agent_id`/`owner_session_id`): preserves active writer worktrees if intact
   *   on disk, or marks `broken` if vanished — NEVER discards owned teammate work.
   */
  async reconcilePoolOnStartup(options: WorktreePoolReconcileOptions = {}): Promise<WorktreePoolReconcileReport> {
    const rows = (options.onlyUnownedPending
      ? this.db.rawDb
        .prepare(
          `SELECT * FROM worktree_pool_entries
           WHERE pool_state IN ('preparing', 'prepared', 'refreshing', 'broken', 'dirty')
             AND owner_agent_id IS NULL
             AND owner_session_id IS NULL
           ORDER BY created_at ASC`,
        )
        .all()
      : this.db.rawDb
        .prepare("SELECT * FROM worktree_pool_entries WHERE pool_state != 'archived' ORDER BY created_at ASC")
        .all()) as unknown as PoolEntryRow[];

    const recoveredToArchived: string[] = [];
    const recoveredToDirty: string[] = [];
    const evictedExpired: string[] = [];
    const markedBroken: string[] = [];
    const preservedActive: string[] = [];
    const removedUnclaimedPrepared: string[] = [];
    const removedOrphanedPaths: string[] = [];
    const nowMs = this.now().getTime();

    for (const row of rows) {
      const entry = rowToEntry(row);
      const ts = this.nowIso();
      const unowned = !entry.ownerAgentId && !entry.ownerSessionId;
      const halfRemoved = unowned && this.worktrees.halfRemoved(entry.worktreePath); // whatever its row says, its removal had begun

      if (!halfRemoved && (entry.poolState === 'broken' || (entry.poolState === 'dirty' && unowned))) {
        if (unowned && await this.confirmedGone(entry)) {
          const result = this.db.rawDb.prepare(`UPDATE worktree_pool_entries SET pool_state = 'archived', updated_at = ?
            WHERE id = ? AND worktree_path = ? AND pool_state = ? AND owner_session_id IS NULL AND owner_agent_id IS NULL`)
            .run(ts, entry.id, entry.worktreePath, entry.poolState);
          if (result.changes) recoveredToArchived.push(entry.id);
        } else if (unowned && await this.retrySpare(entry)) recoveredToArchived.push(entry.id);
        else preservedActive.push(entry.id);
        continue;
      }

      if (halfRemoved || entry.poolState === 'preparing' || entry.poolState === 'refreshing') {
        if (!unowned) {
          // Never discard an entry carrying an owner; preserve on disk as dirty (or broken if missing).
          const ownedWt = fs.existsSync(path.join(entry.worktreePath, '.git'))
            ? this.worktrees.describe(entry.worktreePath)
            : undefined;
          if (ownedWt && ownedWt.branch === entry.branch) {
            this.db.transaction((raw) => {
              raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(ts, entry.id);
            });
            recoveredToDirty.push(entry.id);
          } else {
            this.db.transaction((raw) => {
              raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken', updated_at = ? WHERE id = ?").run(ts, entry.id);
            });
            markedBroken.push(entry.id);
          }
          continue;
        }
        if (entry.worktreePath.startsWith('__preparing__:')) {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'archived', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?").run(ts, entry.id);
          });
          recoveredToArchived.push(entry.id);
          continue;
        }
        if (this.hasActiveRowAtPath(entry.id, entry.worktreePath)) {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken', updated_at = ? WHERE id = ?").run(ts, entry.id);
          });
          markedBroken.push(entry.id);
          continue;
        }
        if (!fs.existsSync(path.join(entry.worktreePath, '.git'))) {
          const discard = await this.discardOrKeep(entry);
          if (discard.outcome === 'removed' || discard.outcome === 'missing') {
            this.db.transaction((raw) => {
              raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'archived', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?").run(ts, entry.id);
            });
            recoveredToArchived.push(entry.id);
          } else {
            const back = halfRemoved && fs.existsSync(path.join(entry.worktreePath, '.git')); // it is whole again, and holds something
            this.db.transaction((raw) => {
              raw.prepare('UPDATE worktree_pool_entries SET pool_state = ?, updated_at = ? WHERE id = ?').run(back ? 'dirty' : 'broken', ts, entry.id);
            });
            (back ? recoveredToDirty : markedBroken).push(entry.id);
          }
          continue;
        }
        const prepWt = this.worktrees.describe(entry.worktreePath);
        if (!prepWt || !isPoolPreparedBranch(entry.repositoryKey, entry.branch)
            || (entry.baseCommitSha !== '0'.repeat(40) && entry.baseCommitSha !== prepWt.base)
            || !(await this.verifyEntryRepositoryIdentity(entry, prepWt))) {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken', updated_at = ? WHERE id = ?").run(ts, entry.id);
          });
          markedBroken.push(entry.id);
          continue;
        }
        if (!await this.untouched(prepWt)) {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(ts, entry.id);
          });
          recoveredToDirty.push(entry.id);
          continue;
        }
        const discard = await this.discardOrKeep(entry);
        if (discard.outcome === 'removed' || discard.outcome === 'missing') {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'archived', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?").run(ts, entry.id);
          });
          recoveredToArchived.push(entry.id);
        } else {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(ts, entry.id);
          });
          recoveredToDirty.push(entry.id);
        }
        continue;
      }

      const wt = fs.existsSync(path.join(entry.worktreePath, '.git'))
        ? this.worktrees.describe(entry.worktreePath)
        : undefined;
      const validOnDisk = !!wt && wt.branch === entry.branch;

      if (!validOnDisk) {
        // A failed inspection does not release an owner. Keep the binding for recovery.
        this.db.transaction((raw) => {
          raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken', updated_at = ? WHERE id = ?").run(ts, entry.id);
        });
        markedBroken.push(entry.id);
        continue;
      }

      if (entry.poolState === 'integrating') {
        this.db.transaction((raw) => {
          raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(ts, entry.id);
        });
        recoveredToDirty.push(entry.id);
        continue;
      }

      if (entry.poolState === 'claimed' || entry.poolState === 'dirty') {
        preservedActive.push(entry.id);
        continue;
      }

      if (entry.poolState === 'prepared') {
        if (!unowned) {
          preservedActive.push(entry.id);
          continue;
        }
        if (this.hasActiveRowAtPath(entry.id, entry.worktreePath) || !isPoolPreparedBranch(entry.repositoryKey, entry.branch)
            || entry.baseCommitSha !== wt.base || !(await this.verifyEntryRepositoryIdentity(entry, wt))) {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'broken', updated_at = ? WHERE id = ?").run(ts, entry.id);
          });
          markedBroken.push(entry.id);
          continue;
        }
        if (!options.discardUnclaimedPrepared && !await this.untouched(wt)) {
          this.db.transaction((raw) => {
            raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(ts, entry.id);
          });
          recoveredToDirty.push(entry.id);
          continue;
        }
        const expired = this.isExpired(entry, nowMs);
        if (expired || options.discardUnclaimedPrepared) {
          const discard = await this.discardOrKeep(entry);
          if (discard.outcome === 'removed' || discard.outcome === 'missing') {
            this.db.transaction((raw) => {
              raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'archived', owner_agent_id = NULL, owner_session_id = NULL, updated_at = ? WHERE id = ?").run(ts, entry.id);
            });
            if (expired) evictedExpired.push(entry.id);
            else removedUnclaimedPrepared.push(entry.id);
          } else {
            this.db.transaction((raw) => {
              raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(ts, entry.id);
            });
            recoveredToDirty.push(entry.id);
          }
        }
      }
    }

    return {
      checked: rows.length,
      recoveredToArchived,
      recoveredToDirty,
      evictedExpired,
      markedBroken,
      preservedActive,
      ...(options.discardUnclaimedPrepared ? { removedUnclaimedPrepared, removedOrphanedPaths } : {}),
    };
  }

  /** Returns the current pool state counts, per-repository breakdown, limits, and active entries. */
  status(options: { readonly includeArchived?: boolean } = {}): WorktreePoolStatus {
    const allRows = this.db.rawDb
      .prepare('SELECT * FROM worktree_pool_entries ORDER BY created_at ASC')
      .all() as unknown as PoolEntryRow[];

    const counts: Record<WorktreePoolState, number> = {
      preparing: 0,
      prepared: 0,
      claimed: 0,
      dirty: 0,
      integrating: 0,
      refreshing: 0,
      archived: 0,
      broken: 0,
    };
    const byRepoMut: Record<string, { prepared: number; active: number; broken: number; archived: number }> = {};
    const entries: WorktreePoolEntry[] = [];

    for (const row of allRows) {
      const entry = rowToEntry(row);
      counts[entry.poolState] += 1;
      const bucket = byRepoMut[entry.repositoryKey] ?? (byRepoMut[entry.repositoryKey] = { prepared: 0, active: 0, broken: 0, archived: 0 });
      if (entry.poolState === 'prepared' || entry.poolState === 'preparing' || entry.poolState === 'refreshing') {
        bucket.prepared += 1;
      } else if (ACTIVE_WRITER_STATES.has(entry.poolState)) {
        bucket.active += 1;
      } else if (entry.poolState === 'broken') {
        bucket.broken += 1;
      } else if (entry.poolState === 'archived') {
        bucket.archived += 1;
      }
      if (options.includeArchived || entry.poolState !== 'archived') {
        entries.push(entry);
      }
    }

    return {
      limits: this.limits,
      activePrepCount: this.activePrepCount,
      counts,
      byRepository: byRepoMut,
      entries,
    };
  }

  /**
   * Returns a strictly sanitized workspace overview read model matching `NativeWorkspaceOverviewSnapshot['worktrees']`
   * counts and entry fields. NEVER exposes raw OS absolute paths (`worktreePath`), session IDs, or secrets.
   */
  getOverviewEntries(limit = 25): WorktreePoolOverview {
    const cappedLimit = Number.isFinite(limit) ? Math.max(0, Math.min(Math.floor(limit), 200)) : 25;
    const countRows = this.db.rawDb
      .prepare('SELECT pool_state, COUNT(*) AS cnt FROM worktree_pool_entries GROUP BY pool_state')
      .all() as unknown as Array<{ pool_state: string; cnt: number }>;

    const counts: Record<WorktreePoolState, number> = {
      preparing: 0,
      prepared: 0,
      claimed: 0,
      dirty: 0,
      integrating: 0,
      refreshing: 0,
      archived: 0,
      broken: 0,
    };
    for (const r of countRows) {
      const state = WorktreePoolStateSchema.parse(r.pool_state);
      counts[state] = Number(r.cnt);
    }

    const rows = cappedLimit > 0
      ? (this.db.rawDb
        .prepare(
          `SELECT id, repository_key, branch, pool_state, owner_agent_id, updated_at
           FROM worktree_pool_entries
           ORDER BY CASE WHEN pool_state = 'archived' THEN 1 ELSE 0 END ASC, updated_at DESC, created_at DESC
           LIMIT ?`,
        )
        .all(cappedLimit) as unknown as Array<Pick<PoolEntryRow, 'id' | 'repository_key' | 'branch' | 'pool_state' | 'owner_agent_id' | 'updated_at'>>)
      : [];

    const entries: WorktreeOverviewEntry[] = rows.map((row) => ({
      id: row.id,
      repositoryKey: sanitizeOverviewRepositoryKey(row.repository_key),
      branch: redactSecrets(row.branch).slice(0, 160),
      poolState: WorktreePoolStateSchema.parse(row.pool_state),
      ...(row.owner_agent_id ? { ownerAgentId: redactSecrets(row.owner_agent_id).slice(0, 128) } : {}),
      updatedAt: row.updated_at,
    }));

    return {
      prepared: counts.prepared,
      claimed: counts.claimed,
      dirty: counts.dirty,
      archived: counts.archived,
      broken: counts.broken,
      entries,
    };
  }

  /** Resolves the underlying `AgentWorktree` record for a pool entry without weakening any `WorktreeService` check. */
  describeWorktree(entryId: string): AgentWorktree {
    const entry = this.getEntry(entryId);
    if (!entry) throw coded(`Worktree pool entry "${entryId}" not found.`, 'NOT_FOUND');
    const wt = this.worktrees.describe(entry.worktreePath);
    if (!wt || wt.branch !== entry.branch) {
      throw coded(`Worktree "${entryId}" is missing or invalid on disk.`, 'CONFLICT');
    }
    return wt;
  }

  /** Scans changes in a pooled worktree directly via `WorktreeService.scan()` (preserving all `unsafePath` & snapshot guards). */
  async scanEntry(entryId: string, limit = 500): Promise<WorktreeScan> {
    const wt = this.describeWorktree(entryId);
    const scan = await this.worktrees.scan(wt, limit);
    return {
      ...scan,
      entries: scan.entries.map((e) => (
        !e.unsafe && EXTRA_SECRET_KEY_JSON_RE.test(e.path)
          ? { ...e, unsafe: 'This looks like a credentials file; Lattice Aspect never integrates or shows it.' }
          : e
      )),
    };
  }

  /** Builds a reviewable hunk diff directly via `WorktreeService.fileDiff()` (preserving `hunks.ts` verification & secret guards). */
  async fileDiffEntry(
    entryId: string,
    entry: Parameters<WorktreeService['fileDiff']>[1],
    maxLines = 4000,
  ): Promise<FileDiff> {
    const wt = this.describeWorktree(entryId);
    return this.worktrees.fileDiff(wt, entry, maxLines);
  }

  /**
   * Runs selective per-file / per-hunk three-way integration directly through `WorktreeService.integrateSelected()`,
   * updating durable pool state (`integrating -> claimed | dirty`) and `base_commit_sha` without weakening any guard.
   */
  async integrateEntrySelected(
    entryId: string,
    handle: string,
    selection: Selection,
    options: { readonly ownerSessionId?: string } = {},
  ): Promise<SelectiveResult> {
    const entry = this.markIntegrating(entryId, options.ownerSessionId);
    const wt = this.describeWorktree(entryId);
    try {
      for (const file of selection.files) {
        if (EXTRA_SECRET_KEY_JSON_RE.test(file.path)) {
          throw coded(`${file.path}: This looks like a credentials file; Lattice Aspect never integrates or shows it.`, 'FORBIDDEN');
        }
      }
      const result = await this.worktrees.integrateSelected(wt, handle, selection);
      const nextWt = result.worktree ?? wt;
      const remaining = await this.worktrees.changes(nextWt);
      const nextState: WorktreePoolState = remaining.files.length > 0 ? 'dirty' : 'claimed';
      const ts = this.nowIso();
      this.db.transaction((raw) => {
        raw.prepare(
          'UPDATE worktree_pool_entries SET pool_state = ?, base_commit_sha = ?, updated_at = ? WHERE id = ?',
        ).run(nextState, nextWt.base, ts, entry.id);
      });
      return result;
    } catch (err) {
      // Restore active dirty state on failure (e.g. unsafePath FORBIDDEN or partial write error) without losing ownership.
      this.db.transaction((raw) => {
        raw.prepare("UPDATE worktree_pool_entries SET pool_state = 'dirty', updated_at = ? WHERE id = ?").run(this.nowIso(), entry.id);
      });
      throw err;
    }
  }
}
