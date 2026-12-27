import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isInside } from '../lib/paths.js';
import { coded } from '../lib/http.js';
import type { RevisionReviewStore } from './revision-reviews.js';
import {
  isWorktreePoolUseEnabled,
  type WorktreePoolReconcileReport,
  type WorktreePoolRuntimeStatus,
  type WorktreePrepPool,
} from './worktree-pool.js';
import {
  canonicalRepositoryKey,
  markFailClosedWorktreeError,
  unsafePath,
  worktreeIdentity,
  type AgentWorktree,
  type WorktreeAdoptFallback,
  type WorktreeRevisionShiftEvent,
  type WorktreeService,
} from './worktrees.js';

export interface UnresolvedWorktreeRollback {
  readonly at: string;
  readonly entryId: string;
  readonly path: string;
  readonly reason: string;
  readonly staleMetadataPaths?: readonly string[];
  readonly markerDurable?: boolean;
  readonly markerPaths?: readonly string[];
  readonly markerWriteErrors?: readonly string[];
}

const MAX_UNRESOLVED_ROLLBACKS = 50;

function adoptedFallbackOf(err: unknown): WorktreeAdoptFallback | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = (err as { adoptedFallback?: unknown }).adoptedFallback;
  if (!candidate || typeof candidate !== 'object') return undefined;
  const fb = candidate as {
    path?: unknown;
    branch?: unknown;
    unresolved?: unknown;
    reason?: unknown;
    staleMetadataPaths?: unknown;
    markerDurable?: unknown;
    markerPaths?: unknown;
    markerWriteErrors?: unknown;
  };
  if (typeof fb.path !== 'string' || !fb.path || typeof fb.branch !== 'string') return undefined;
  const unresolved = fb.unresolved === true;
  if (!unresolved && !fb.branch) return undefined;
  const reason = typeof fb.reason === 'string' && fb.reason ? fb.reason : undefined;
  const staleMetadataPaths = Array.isArray(fb.staleMetadataPaths)
    ? fb.staleMetadataPaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : undefined;
  const markerDurable = typeof fb.markerDurable === 'boolean' ? fb.markerDurable : undefined;
  const markerPaths = Array.isArray(fb.markerPaths)
    ? fb.markerPaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : undefined;
  const markerWriteErrors = Array.isArray(fb.markerWriteErrors)
    ? fb.markerWriteErrors.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : undefined;
  return {
    path: fb.path,
    branch: fb.branch,
    ...(unresolved ? { unresolved: true } : {}),
    ...(reason ? { reason } : {}),
    ...(staleMetadataPaths?.length ? { staleMetadataPaths } : {}),
    ...(markerDurable !== undefined ? { markerDurable } : {}),
    ...(markerPaths?.length ? { markerPaths } : {}),
    ...(markerWriteErrors?.length ? { markerWriteErrors } : {}),
  };
}

export interface BoundProjectLike {
  readonly id: string;
  readonly rootPath?: string;
  readonly archived?: boolean;
}

export interface WorktreePoolCoordinatorOptions {
  readonly worktrees: WorktreeService;
  readonly getPool: () => WorktreePrepPool | undefined;
  readonly getRevisionReviews: () => RevisionReviewStore | undefined;
  readonly getProjects: () => readonly BoundProjectLike[];
  /** Explicit override for `LATTICE_NATIVE_WORKTREE_POOL_USE` (defaults to `isWorktreePoolUseEnabled()`, OFF in v1 & v2). */
  readonly isUseEnabled?: () => boolean;
}

/**
 * Coordinates live production wiring between `WorktreeService`, `WorktreePrepPool`, project binding,
 * startup/shutdown reconciliation, System status reporting, and `RevisionReviewStore.reconcileRevisionShift`.
 *
 * All live pooling & auto-reconcile behavior is strictly gated behind `LATTICE_NATIVE_WORKTREE_POOL_USE`
 * (OFF by default in both v1 and v2).
 */
export class WorktreePoolCoordinator {
  private readonly worktrees: WorktreeService;
  private readonly getPool: () => WorktreePrepPool | undefined;
  private readonly getRevisionReviews: () => RevisionReviewStore | undefined;
  private readonly getProjects: () => readonly BoundProjectLike[];
  private readonly checkUseEnabled: () => boolean;

  private bound = false;
  private stopping = false;
  private drainUntil?: number;
  private startupReconciled = false;
  private startupRemovedCount = 0;
  private poolClaims = 0;
  private directFallbacks = 0;
  private failClosedRefusals = 0;
  private lastReconcileReport: WorktreePoolReconcileReport | undefined;
  private readonly unresolvedRollbacks: UnresolvedWorktreeRollback[] = [];
  private readonly unresolvedByTargetDir = new Map<string, UnresolvedWorktreeRollback>();
  private readonly pendingWarms = new Set<Promise<unknown>>();
  private unsubRevisionMoved?: () => void;

  constructor(options: WorktreePoolCoordinatorOptions) {
    this.worktrees = options.worktrees;
    this.getPool = options.getPool;
    this.getRevisionReviews = options.getRevisionReviews;
    this.getProjects = options.getProjects;
    this.checkUseEnabled = options.isUseEnabled ?? (() => isWorktreePoolUseEnabled());
  }

  isUseEnabled(): boolean {
    return !this.stopping && this.checkUseEnabled() && Boolean(this.getPool());
  }

  /** Attaches the pool backend and revision-shift listener to `WorktreeService`. */
  attach(): void {
    if (this.bound) return;
    this.bound = true;

    this.worktrees.attachPool({
      isUseEnabled: () => this.isUseEnabled(),
      assertCanUseWorktreePath: (input) => this.assertCanUseWorktreePath(input),
      claimPrepared: (input) => this.claimPreparedForService(input),
      locateOwned: (input) => this.locateOwnedForService(input),
      onWorktreeDiscarded: (rec) => {
        try { this.getPool()?.markWorktreeDiscarded(rec); } catch { /* best-effort */ }
      },
    });

    this.unsubRevisionMoved = this.worktrees.onRevisionMoved((event) => this.handleRevisionMoved(event));
  }

  private resolveRepoKey(projectRoot: string, availTop: string): string {
    const pool = this.getPool();
    if (pool) {
      const byRoot = pool.findRepositoryKeyForRoot(projectRoot);
      if (byRoot) return byRoot;
      const byTop = pool.findRepositoryKeyForRoot(availTop);
      if (byTop) return byTop;
    }
    const target = path.resolve(projectRoot).toLowerCase();
    const topTarget = path.resolve(availTop).toLowerCase();
    for (const p of this.getProjects()) {
      if (!p.rootPath || p.archived) continue;
      const pNorm = path.resolve(p.rootPath).toLowerCase();
      if (pNorm === target || pNorm === topTarget) {
        pool?.registerRepository(p.id, p.rootPath);
        return p.id;
      }
    }
    pool?.registerRepository(availTop, availTop);
    return availTop;
  }

  private lookupRepoKeyReadOnly(projectRoot: string, availTop: string): string | undefined {
    const pool = this.getPool();
    if (pool) {
      const byRoot = pool.findRepositoryKeyForRoot(projectRoot);
      if (byRoot) return byRoot;
      const byTop = pool.findRepositoryKeyForRoot(availTop);
      if (byTop) return byTop;
    }
    const target = path.resolve(projectRoot).toLowerCase();
    const topTarget = path.resolve(availTop).toLowerCase();
    for (const p of this.getProjects()) {
      if (!p.rootPath || p.archived) continue;
      const pNorm = path.resolve(p.rootPath).toLowerCase();
      if (pNorm === target || pNorm === topTarget) return p.id;
    }
    return availTop;
  }

  private locateOwnedForService(input: {
    projectRoot: string;
    teamKey: string;
    handle: string;
    avail: { top: string; rel: string; common: string };
  }): { path: string; branch: string } | undefined {
    const pool = this.getPool();
    if (!pool) return undefined;
    const repositoryKey = this.lookupRepoKeyReadOnly(input.projectRoot, input.avail.top);
    if (!repositoryKey) return undefined;
    const ownerSessionId = `${input.teamKey}:${input.handle}`;
    try {
      const entry = pool.findOwnedEntry(repositoryKey, ownerSessionId);
      if (!entry) return undefined;
      return { path: entry.worktreePath, branch: entry.branch };
    } catch {
      return undefined;
    }
  }

  private assertCanUseWorktreePath(input: {
    teamKey: string;
    handle: string;
    targetDir: string;
    targetBranch: string;
  }): void {
    const normalizedTarget = path.resolve(input.targetDir).toLowerCase();
    const ownerSessionId = `${input.teamKey}:${input.handle}`;
    const unresolved = this.unresolvedRollbacks.find(
      (entry) => path.resolve(entry.path).toLowerCase() === normalizedTarget,
    ) ?? this.unresolvedByTargetDir.get(normalizedTarget);
    if (unresolved) {
      this.failClosedRefusals += 1;
      throw markFailClosedWorktreeError(
        coded(
          `Target worktree path ${input.targetDir} has an unresolved adoption rollback (${unresolved.entryId}): ${unresolved.reason}. Nothing was changed.`,
          'CONFLICT',
        ),
        {
          adoptedFallback: {
            path: unresolved.path,
            branch: '',
            unresolved: true,
            reason: unresolved.reason,
            ...(unresolved.staleMetadataPaths?.length ? { staleMetadataPaths: [...unresolved.staleMetadataPaths] } : {}),
            ...(unresolved.markerDurable !== undefined ? { markerDurable: unresolved.markerDurable } : {}),
            ...(unresolved.markerPaths?.length ? { markerPaths: [...unresolved.markerPaths] } : {}),
            ...(unresolved.markerWriteErrors?.length ? { markerWriteErrors: [...unresolved.markerWriteErrors] } : {}),
          },
        },
      );
    }

    const pool = this.getPool();
    if (!pool) return;

    const activeEntries = pool.findActiveEntriesAtPath(input.targetDir);
    for (const entry of activeEntries) {
      if (entry.poolState === 'broken') {
        this.failClosedRefusals += 1;
        throw markFailClosedWorktreeError(
          coded(
            `Target worktree path ${input.targetDir} is tracked by broken pool entry "${entry.id}" and requires manual recovery. Nothing was changed.`,
            'CONFLICT',
          ),
        );
      }
      if (entry.ownerSessionId !== ownerSessionId) {
        this.failClosedRefusals += 1;
        throw markFailClosedWorktreeError(
          coded(
            `Target worktree path ${input.targetDir} is owned by another active pool entry "${entry.id}" (${entry.poolState}). Nothing was changed.`,
            'CONFLICT',
          ),
        );
      }
      if (entry.branch !== input.targetBranch) {
        this.failClosedRefusals += 1;
        throw markFailClosedWorktreeError(
          coded(
            `Target worktree path ${input.targetDir} holds un-adopted pool entry "${entry.id}" on branch "${entry.branch}" instead of "${input.targetBranch}". Nothing was changed.`,
            'CONFLICT',
          ),
        );
      }
    }
  }

  private async claimPreparedForService(input: {
    projectRoot: string;
    teamKey: string;
    handle: string;
    avail: { top: string; rel: string; common: string };
    targetDir: string;
    targetBranch: string;
  }): Promise<AgentWorktree | undefined> {
    const pool = this.getPool();
    if (!pool || !this.isUseEnabled()) return undefined;

    const repositoryKey = this.resolveRepoKey(input.projectRoot, input.avail.top);
    const ownerSessionId = `${input.teamKey}:${input.handle}`;
    const claimed = await pool.claimPreparedWorktree({
      repositoryKey,
      ownerAgentId: input.handle,
      ownerSessionId,
    });
    if (!claimed) {
      this.directFallbacks += 1;
      return undefined;
    }

    const normalizedClaimPath = path.resolve(claimed.worktreePath).toLowerCase();
    const normalizedTargetPath = path.resolve(input.targetDir).toLowerCase();
    const unresolvedClaim = this.unresolvedRollbacks.find(
      (entry) => entry.entryId === claimed.entryId
        || path.resolve(entry.path).toLowerCase() === normalizedClaimPath,
    ) ?? this.unresolvedByTargetDir.get(normalizedClaimPath) ?? this.unresolvedByTargetDir.get(normalizedTargetPath);
    if (unresolvedClaim) {
      this.failClosedRefusals += 1;
      throw markFailClosedWorktreeError(
        coded(
          `Worktree at ${claimed.worktreePath} has an unresolved adoption rollback (${unresolvedClaim.entryId}): ${unresolvedClaim.reason}. Nothing was changed.`,
          'CONFLICT',
        ),
        {
          adoptedFallback: {
            path: unresolvedClaim.path,
            branch: '',
            unresolved: true,
            reason: unresolvedClaim.reason,
            ...(unresolvedClaim.staleMetadataPaths?.length ? { staleMetadataPaths: [...unresolvedClaim.staleMetadataPaths] } : {}),
            ...(unresolvedClaim.markerDurable !== undefined ? { markerDurable: unresolvedClaim.markerDurable } : {}),
            ...(unresolvedClaim.markerPaths?.length ? { markerPaths: [...unresolvedClaim.markerPaths] } : {}),
            ...(unresolvedClaim.markerWriteErrors?.length ? { markerWriteErrors: [...unresolvedClaim.markerWriteErrors] } : {}),
          },
        },
      );
    }

    // Enforce persisted (and non-ENOENT inspection / in-process) unresolved rollback markers on the claimed
    // actual path before any already-owned return, pointer write, refresh, adoption, or discard.
    try {
      this.worktrees.assertNoUnresolvedMarker(claimed.worktreePath);
    } catch (markerErr) {
      this.failClosedRefusals += 1;
      throw markerErr;
    }

    const described = this.worktrees.describe(claimed.worktreePath);
    const liveHead = described ? this.worktrees.readHeadBranch(claimed.worktreePath) : undefined;
    const wtCommon = described ? await this.worktrees.repoCommonDir(claimed.worktreePath) : undefined;
    const identityValid = Boolean(
      described
      && described.branch === claimed.branch
      && liveHead === claimed.branch
      && wtCommon
      && path.resolve(wtCommon).toLowerCase() === path.resolve(input.avail.common).toLowerCase(),
    );

    // Ownership safety: an already-owned worktree returned on retry is NEVER refreshed or discarded on failure,
    // and MUST fail closed if its live HEAD, repository identity, or pool state cannot be verified.
    if (claimed.alreadyOwned) {
      if (!described || !identityValid) {
        this.failClosedRefusals += 1;
        throw markFailClosedWorktreeError(
          coded(
            `Owned worktree at ${claimed.worktreePath} failed live identity verification (HEAD=${liveHead ?? 'unverifiable'}, expected=${claimed.branch}). Nothing was changed.`,
            'CONFLICT',
          ),
        );
      }
      this.assertCanUseWorktreePath({
        teamKey: input.teamKey,
        handle: input.handle,
        targetDir: claimed.worktreePath,
        targetBranch: claimed.branch,
      });
      const wt: AgentWorktree = {
        ...described,
        cwd: path.join(described.path, input.avail.rel),
        rel: input.avail.rel,
      };
      this.worktrees.writeCanonicalPointer(input.targetDir, wt);
      return wt;
    }

    if (!described || !identityValid) {
      this.directFallbacks += 1;
      return undefined;
    }

    // Verify clean state and target-path ownership BEFORE mutating or adopting.
    if (!await this.worktrees.untouched(described)) {
      pool.markDirty(claimed.entryId, ownerSessionId);
      this.directFallbacks += 1;
      return undefined;
    }

    try {
      pool.assertCanAdoptPath(claimed.entryId, input.targetDir);
    } catch (adoptCheckErr) {
      await pool.safeDiscardFreshClaim(claimed.entryId, ownerSessionId, claimed.worktreePath, claimed.branch).catch(() => undefined);
      this.failClosedRefusals += 1;
      throw markFailClosedWorktreeError(
        adoptCheckErr instanceof Error ? adoptCheckErr : coded(String(adoptCheckErr), 'CONFLICT'),
      );
    }

    try {
      const refreshed = await this.worktrees.refresh(described, input.handle, true);
      if (refreshed.conflicts > 0) {
        await pool.safeDiscardFreshClaim(claimed.entryId, ownerSessionId, claimed.worktreePath, claimed.branch).catch(() => undefined);
        this.directFallbacks += 1;
        return undefined;
      }
      const adopted = await this.worktrees.adoptPrepared(refreshed.worktree, {
        avail: input.avail,
        dir: input.targetDir,
        branch: input.targetBranch,
      });
      pool.updateEntryLocation(claimed.entryId, {
        worktreePath: adopted.path,
        branch: adopted.branch,
        baseCommitSha: adopted.base,
        expectedOwnerSessionId: ownerSessionId,
      });
      this.poolClaims += 1;
      // Replenish 1 prepared worktree in the background for this bound repository.
      this.scheduleEnsureOnePrepared(repositoryKey, input.projectRoot);
      return adopted;
    } catch (err) {
      const fb = adoptedFallbackOf(err);
      if (fb?.unresolved) {
        // Unresolved rollback identity: NEVER discard; preserve worktree on disk and DB entry, record explicitly, and fail closed.
        const reason = fb.reason ?? 'Worktree adoption rollback identity could not be verified.';
        if (
          path.resolve(fb.path).toLowerCase() !== path.resolve(claimed.worktreePath).toLowerCase()
          && fs.existsSync(path.join(fb.path, '.git'))
        ) {
          try {
            pool.updateEntryLocation(claimed.entryId, {
              worktreePath: fb.path,
              branch: fb.branch || claimed.branch,
              expectedOwnerSessionId: ownerSessionId,
            });
          } catch {
            // Preserve existing DB entry if another active row owns fb.path.
          }
        }
        const record: UnresolvedWorktreeRollback = {
          at: new Date().toISOString(),
          entryId: claimed.entryId,
          path: fb.path,
          reason,
          ...(fb.staleMetadataPaths?.length ? { staleMetadataPaths: [...fb.staleMetadataPaths] } : {}),
          ...(fb.markerDurable !== undefined ? { markerDurable: fb.markerDurable } : {}),
          ...(fb.markerPaths?.length ? { markerPaths: [...fb.markerPaths] } : {}),
          ...(fb.markerWriteErrors?.length ? { markerWriteErrors: [...fb.markerWriteErrors] } : {}),
        };
        this.unresolvedRollbacks.push(record);
        const dirsToBlock = new Set<string>([
          path.resolve(input.targetDir).toLowerCase(),
          path.resolve(fb.path).toLowerCase(),
          ...(fb.markerPaths ?? []).map((p) => path.resolve(p.replace(/\.unresolved\.json$/i, '')).toLowerCase()),
        ]);
        for (const normalizedDir of dirsToBlock) {
          this.unresolvedByTargetDir.delete(normalizedDir);
          this.unresolvedByTargetDir.set(normalizedDir, record);
        }
        while (this.unresolvedByTargetDir.size > MAX_UNRESOLVED_ROLLBACKS) {
          const oldestKey = this.unresolvedByTargetDir.keys().next().value;
          if (oldestKey === undefined) break;
          this.unresolvedByTargetDir.delete(oldestKey);
        }
        if (this.unresolvedRollbacks.length > MAX_UNRESOLVED_ROLLBACKS) {
          this.unresolvedRollbacks.splice(0, this.unresolvedRollbacks.length - MAX_UNRESOLVED_ROLLBACKS);
        }
        console.warn(`[worktree-pool] preserving worktree after unresolved adoption rollback (${claimed.entryId}): ${reason}`);
        this.failClosedRefusals += 1;
        const durabilitySuffix = fb.markerDurable === false && !/durable marker write failed/i.test(reason)
          ? ' (durable marker write failed; in-process guard active, cross-restart protection not guaranteed)'
          : '';
        throw markFailClosedWorktreeError(
          coded(
            `Refusing to use worktree at ${fb.path}: unresolved adoption rollback (${claimed.entryId}): ${reason}${durabilitySuffix}. Nothing was changed.`,
            'CONFLICT',
          ),
          { adoptedFallback: fb },
        );
      } else if (fb) {
        if (fb.staleMetadataPaths?.length) {
          console.warn(`[worktree-pool] adoption rollback left ${fb.staleMetadataPaths.length} stale metadata file(s) for ${claimed.entryId}`);
        }
        let crossOwnerConflict: unknown;
        try {
          if (
            path.resolve(fb.path).toLowerCase() !== path.resolve(claimed.worktreePath).toLowerCase()
            || fb.branch !== claimed.branch
          ) {
            pool.updateEntryLocation(claimed.entryId, {
              worktreePath: fb.path,
              branch: fb.branch,
              expectedOwnerSessionId: ownerSessionId,
            });
          }
          await pool.safeDiscardFreshClaim(claimed.entryId, ownerSessionId, fb.path, fb.branch);
        } catch (rollbackErr) {
          // Best-effort: never discard if another active row owns the fallback path.
          crossOwnerConflict = rollbackErr;
        }
        const targetStillPresent = fs.existsSync(path.join(input.targetDir, '.git'));
        if (crossOwnerConflict || targetStillPresent) {
          this.failClosedRefusals += 1;
          const detail = crossOwnerConflict instanceof Error
            ? crossOwnerConflict.message
            : `Worktree at ${input.targetDir} could not be discarded during adoption rollback and was preserved.`;
          throw markFailClosedWorktreeError(
            coded(
              `Refusing to fall back to ${input.targetDir}: ${detail} Nothing was changed.`,
              'CONFLICT',
            ),
            { adoptedFallback: fb },
          );
        }
      } else {
        await pool.safeDiscardFreshClaim(claimed.entryId, ownerSessionId, claimed.worktreePath, claimed.branch).catch(() => undefined);
        if ((err as { code?: string })?.code === 'CONFLICT' && fs.existsSync(path.join(input.targetDir, '.git'))) {
          this.failClosedRefusals += 1;
          throw markFailClosedWorktreeError(err instanceof Error ? err : coded(String(err), 'CONFLICT'));
        }
      }
      this.directFallbacks += 1;
      return undefined;
    }
  }

  private scheduleEnsureOnePrepared(repositoryKey: string, projectRoot: string): void {
    if (this.stopping || !this.isUseEnabled()) return;
    const pool = this.getPool();
    if (!pool) return;
    const work = pool.ensureOnePrepared(repositoryKey, projectRoot).catch((err) => {
      console.warn(`[worktree-pool] failed to prepare worktree for ${repositoryKey}: ${(err as Error).message}`);
    });
    this.pendingWarms.add(work);
    void work.finally(() => { this.pendingWarms.delete(work); });
  }

  /**
   * Startup hook: registers currently bound projects (in memory), reconciles tracked SQLite pool entries (gated so
   * when `LATTICE_NATIVE_WORKTREE_POOL_USE` is OFF and no unowned `preparing`/`prepared` rows exist, nothing touches
   * the filesystem), and — when `LATTICE_NATIVE_WORKTREE_POOL_USE` is ON — prepares 1 worktree per bound git repository.
   */
  async onStartup(): Promise<WorktreePoolReconcileReport | undefined> {
    const pool = this.getPool();
    if (!pool) return undefined;

    const boundProjects = this.getProjects().filter((p) => !p.archived && Boolean(p.rootPath));
    for (const project of boundProjects) {
      if (!project.rootPath) continue;
      try {
        pool.registerRepository(project.id, project.rootPath);
      } catch {
        continue;
      }
    }

    const useEnabled = this.isUseEnabled();
    if (!useEnabled && !pool.hasUnownedPendingEntries()) {
      const emptyReport: WorktreePoolReconcileReport = {
        checked: 0,
        recoveredToArchived: [],
        recoveredToDirty: [],
        evictedExpired: [],
        markedBroken: [],
        preservedActive: [],
        removedUnclaimedPrepared: [],
        removedOrphanedPaths: [],
      };
      this.lastReconcileReport = emptyReport;
      this.startupReconciled = true;
      this.startupRemovedCount = 0;
      return emptyReport;
    }

    const report = await pool.reconcilePoolOnStartup({
      discardUnclaimedPrepared: true,
      onlyUnownedPending: !useEnabled,
    });
    this.lastReconcileReport = report;
    this.startupReconciled = true;
    this.startupRemovedCount = (report.removedUnclaimedPrepared?.length ?? 0)
      + (report.removedOrphanedPaths?.length ?? 0)
      + report.recoveredToArchived.length
      + report.evictedExpired.length;

    if (useEnabled) {
      for (const project of boundProjects) {
        if (!project.rootPath) continue;
        this.scheduleEnsureOnePrepared(project.id, project.rootPath);
      }
    }
    return report;
  }

  /** Registers a repository with the pool when a project is created or bound; warms 1 worktree if pool use is ON. */
  onProjectBound(projectId: string, rootPath: string | undefined): void {
    const pool = this.getPool();
    if (!pool || !rootPath || this.stopping) return;
    try {
      pool.registerRepository(projectId, rootPath);
    } catch {
      return;
    }
    if (this.isUseEnabled()) {
      this.scheduleEnsureOnePrepared(projectId, rootPath);
    }
  }

  /** Awaits any background warm-ups currently in flight (useful for deterministic shutdown and tests). */
  async waitForPendingWarms(): Promise<void> {
    while (this.pendingWarms.size > 0) {
      await Promise.allSettled([...this.pendingWarms]);
    }
  }

  private readWorktreeFileSafe(worktreePath: string, filePath: string, projectRel?: string): { text: string; snapshotSha: string } | undefined {
    if (unsafePath(filePath, projectRel ?? '')) return undefined;
    const abs = path.resolve(worktreePath, filePath);
    if (!isInside(worktreePath, abs)) return undefined;
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) return undefined;
      const buf = fs.readFileSync(abs);
      return {
        text: buf.toString('utf8'),
        snapshotSha: createHash('sha256').update(buf).digest('hex'),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Production revision-shift listener: when a worktree's base revision moves (`refresh` or `integrateSelected`),
   * reconciles stored open annotations for THAT repository (`repositoryKey`-scoped) whenever `revisionReviews`
   * is active (independent of `LATTICE_NATIVE_WORKTREE_POOL_USE`).
   * - **BB-5:** NEVER triggers optional migration `007` automatically! Passes `reanchor: reviews.hasProvenanceColumns()`
   *   and `allowV7Migration: false` so ordinary v2 refresh/integrate never escalates a folder to v7 without explicit
   *   owner activation. Once provenance storage IS activated, verified annotations auto-reanchor seamlessly.
   * - **BB-7:** `side: 'base'` reconciles against `previousBase -> nextBase` blobs + `-U0` diff; `side: 'after'`
   *   reconciles strictly scoped by `previousSnapshotSha` / `worktreeId` against the moving worktree's actual
   *   working bytes so Worktree A's move NEVER touches Worktree B's annotations.
   */
  async handleRevisionMoved(event: WorktreeRevisionShiftEvent): Promise<void> {
    if (this.stopping) return;
    const reviews = this.getRevisionReviews();
    if (!reviews) return;

    const repoTop = event.repositoryRoot ?? event.worktree.repoTop;
    const projectRel = event.projectRel ?? event.worktree.rel;
    const projectRoot = projectRel ? path.join(repoTop, projectRel) : repoTop;
    const resolvedRepoKey = this.lookupRepoKeyReadOnly(projectRoot, repoTop);
    const canonicalTopKey = repoTop ? canonicalRepositoryKey(repoTop) : undefined;
    const candidateKeys = new Set<string>();
    if (canonicalTopKey) candidateKeys.add(canonicalTopKey);
    if (resolvedRepoKey) candidateKeys.add(resolvedRepoKey);
    if (repoTop) candidateKeys.add(repoTop);

    const openAtPrev = [...candidateKeys].flatMap((repoKey) =>
      reviews.listAnnotations({
        repositoryKey: repoKey,
        revisionRef: event.previousBase,
        status: 'open',
      }),
    );
    if (openAtPrev.length === 0) return;

    // Deduplicate annotations when candidateKeys normalize to the same SQLite repository_key.
    const uniqueOpen = new Map<string, typeof openAtPrev[number]>();
    for (const ann of openAtPrev) {
      uniqueOpen.set(ann.id, ann);
    }

    const groups = new Map<string, {
      projectId: string;
      repositoryKey: string;
      filePath: string;
      hasBase: boolean;
      hasAfter: boolean;
    }>();
    for (const ann of uniqueOpen.values()) {
      const groupKey = `${ann.projectId}\0${ann.repositoryKey}\0${ann.filePath}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          projectId: ann.projectId,
          repositoryKey: ann.repositoryKey,
          filePath: ann.filePath,
          hasBase: false,
          hasAfter: false,
        };
        groups.set(groupKey, group);
      }
      if (ann.side === 'base') group.hasBase = true;
      else group.hasAfter = true;
    }

    // BB-5: only auto-reanchor when v7 provenance storage has ALREADY been explicitly activated by the owner.
    const provenanceActive = reviews.hasProvenanceColumns();
    const wtId = event.worktreeId ?? worktreeIdentity(event.worktree);

    for (const group of groups.values()) {
      try {
        const previousBaseContent = await this.worktrees.readBlobText(event.worktree.path, event.previousBase, group.filePath);
        const nextBaseContent = await this.worktrees.readBlobText(event.worktree.path, event.nextBase, group.filePath);
        const baseFileDeleted = previousBaseContent !== undefined && nextBaseContent === undefined;
        const baseUnifiedDiff = !baseFileDeleted && previousBaseContent !== undefined && nextBaseContent !== undefined
          ? await this.worktrees.diffUnifiedZero(event.worktree.path, event.previousBase, event.nextBase, group.filePath)
          : undefined;

        if (group.hasBase) {
          reviews.reconcileRevisionShift({
            projectId: group.projectId,
            repositoryKey: group.repositoryKey,
            previousRevisionRef: event.previousBase,
            nextRevisionRef: event.nextBase,
            filePath: group.filePath,
            ...(projectRel ? { projectRel } : {}),
            side: 'base',
            ...(baseUnifiedDiff !== undefined ? { unifiedDiff: baseUnifiedDiff } : {}),
            ...(previousBaseContent !== undefined ? { previousContent: previousBaseContent } : {}),
            ...(nextBaseContent !== undefined ? { newContent: nextBaseContent } : {}),
            fileDeleted: baseFileDeleted,
            reanchor: provenanceActive,
            allowV7Migration: false,
          });
        }

        if (group.hasAfter) {
          const prevSnap = event.previousFileSnapshots && Object.prototype.hasOwnProperty.call(event.previousFileSnapshots, group.filePath)
            ? event.previousFileSnapshots[group.filePath]
            : undefined;
          // BB-7: skip after-side reconciliation when pre-move snapshot evidence is absent for this path.
          if (prevSnap !== undefined) {
            const workingFile = this.readWorktreeFileSafe(event.worktree.path, group.filePath, projectRel);
            const workingContent = workingFile?.text;
            const afterFileDeleted = workingContent === undefined;
            const workingMatchesNextBase = workingContent !== undefined && nextBaseContent !== undefined && workingContent === nextBaseContent;
            reviews.reconcileRevisionShift({
              projectId: group.projectId,
              repositoryKey: group.repositoryKey,
              previousRevisionRef: event.previousBase,
              nextRevisionRef: event.nextBase,
              filePath: group.filePath,
              ...(projectRel ? { projectRel } : {}),
              side: 'after',
              worktreeId: wtId,
              previousSnapshotSha: prevSnap,
              ...(workingFile?.snapshotSha ? { nextSnapshotSha: workingFile.snapshotSha } : {}),
              ...(workingMatchesNextBase && baseUnifiedDiff !== undefined ? { unifiedDiff: baseUnifiedDiff } : {}),
              ...(workingMatchesNextBase && previousBaseContent !== undefined ? { previousContent: previousBaseContent } : {}),
              ...(workingContent !== undefined ? { newContent: workingContent } : {}),
              fileDeleted: afterFileDeleted,
              reanchor: provenanceActive,
              allowV7Migration: false,
            });
          }
        }
      } catch (err) {
        console.warn(`[worktree-pool] revision-shift annotation reconcile failed for ${group.filePath}: ${(err as Error).message}`);
      }
    }
  }

  /** Sanitized System status summary (counts & booleans only; zero raw OS paths or secrets). */
  getRuntimeStatus(): WorktreePoolRuntimeStatus {
    const pool = this.getPool();
    let preparedCount = 0;
    let activeCount = 0;
    let registeredRepoCount = 0;
    if (pool) {
      try {
        const overview = pool.getOverviewEntries(0);
        preparedCount = overview.prepared;
        activeCount = overview.claimed + overview.dirty;
        registeredRepoCount = pool.registeredRepositories().length;
      } catch {
        // Pool DB may be closed during teardown.
      }
    }
    return {
      useEnabled: this.checkUseEnabled(),
      boundToWorktreeService: this.bound && Boolean(pool) && this.checkUseEnabled(),
      registeredRepoCount,
      preparedCount,
      activeCount,
      poolClaims: this.poolClaims,
      directFallbacks: this.directFallbacks,
      failClosedRefusals: this.failClosedRefusals,
      startupRemovedCount: this.startupRemovedCount,
      startupReconciled: this.startupReconciled,
    };
  }

  getLastReconcileReport(): WorktreePoolReconcileReport | undefined {
    return this.lastReconcileReport;
  }

  getUnresolvedRollbacks(): readonly UnresolvedWorktreeRollback[] {
    return [...this.unresolvedRollbacks];
  }

  /** Stop admitting work at Quit, before waiting on the other services. In-flight Git operations finish normally. */
  beginStop(): void {
    this.stopping = true;
    this.drainUntil ??= performance.now() + 8_000;
    this.getPool()?.stopPreparing();
  }

  async stop(): Promise<void> {
    this.beginStop();
    await this.waitForPendingWarms();
    const pool = this.getPool();
    if (pool) {
      try {
        // Leave any unstarted removals as durable prepared rows for the next startup, even with pooling off.
        const result = await pool.drainUnclaimedPrepared(() => performance.now() >= this.drainUntil!);
        if (result.deferred) console.warn(`[worktree-pool] ${result.deferred} spare(s) left for the next startup`);
      } catch (err) {
        console.warn(`[worktree-pool] clean-quit drain failed: ${(err as Error).message}`);
      }
    }
    this.worktrees.attachPool(undefined);
    this.unsubRevisionMoved?.();
    this.unsubRevisionMoved = undefined;
    this.bound = false;
  }
}
