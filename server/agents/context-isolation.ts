import crypto from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AgentContextIsolationEnvelopeSchema,
  type AgentContextIsolationEnvelope,
  type AgentRoleDefaults,
  type AgentTrustTier,
  type AllowedBackend,
  type ExecutionCustodyState,
  type PersistentAgent,
} from '../../shared/runtime-contract-v2.js';

export type ContextIsolationErrorCode = 'CONFLICT' | 'PROVIDER_SESSION_BUSY' | 'VAULT_WRITE_CONFLICT' | 'INVALID_INPUT';

export class ContextIsolationError extends Error {
  readonly code: ContextIsolationErrorCode;

  constructor(code: ContextIsolationErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ContextIsolationError';
    this.code = code;
  }
}

export const ACTIVE_CUSTODY_STATES: readonly ExecutionCustodyState[] = ['reserved', 'owned', 'cleanup_pending', 'uncertain'];

export interface FrozenAgentIdentitySnapshot {
  readonly agentId: string;
  readonly handle: string;
  readonly displayName: string;
  readonly configVersion: number;
  readonly persona: string;
  readonly personaHash: string;
  readonly roleDefaults: AgentRoleDefaults;
  readonly trustTier: AgentTrustTier;
  readonly readOnlyDuringTurn: true;
}

export type VaultTrustMode = 'read_only' | 'direct_write_shadow';

export interface VaultTrustScopeInput {
  readonly vaultRoot?: string;
  readonly projectId?: string;
  readonly mode?: VaultTrustMode;
  readonly allowedNotesOrPaths?: readonly string[];
}

export interface ResolvedVaultTrustScope {
  readonly vaultRoot?: string;
  readonly projectId?: string;
  readonly trustTier: AgentTrustTier;
  readonly mode: VaultTrustMode;
  readonly readAllowed: boolean;
  readonly directWriteAllowed: boolean;
  readonly allowedNotesOrPaths: readonly string[];
  readonly auditSessionId: string;
}

export interface ConversationSliceInput {
  readonly conversationId?: string;
  readonly threadId?: string;
  readonly cursorSeq?: number;
  readonly stoppedThroughSeq?: number;
  readonly unseenFromSeq?: number;
  readonly projectedMessageCount?: number;
}

export interface ResolvedConversationSlice {
  readonly conversationId?: string;
  readonly threadId?: string;
  readonly cursorSeq: number;
  readonly lastIncludedSeq: number;
  readonly stoppedThroughSeq: number;
  readonly unseenFromSeq: number;
  readonly projectedMessageCount: number;
  readonly scopeFilterHash: string;
  readonly contextScopeHash: string;
}

export interface WorktreeFenceInput {
  readonly sessionId: string;
  readonly worktreeId?: string;
  readonly cwd: string;
  readonly access: 'read' | 'write';
  readonly hostId: string;
  readonly fencingEpoch: number;
}

export interface ProviderBindingInput {
  readonly provider: AllowedBackend;
  readonly providerSessionId?: string;
  readonly executionSessionId: string;
  readonly allowConcurrentProviderTurn?: boolean;
}

export interface IsolationPreparationInput {
  readonly agent: PersistentAgent;
  readonly sessionId: string;
  readonly hostId: string;
  readonly worktreeId?: string;
  readonly cwd: string;
  readonly access: 'read' | 'write';
  readonly fencingEpoch: number;
  readonly provider: AllowedBackend;
  readonly providerSessionId?: string;
  readonly allowConcurrentProviderTurn?: boolean;
  readonly acquireLocks?: boolean;
  readonly vaultTrust?: VaultTrustScopeInput;
  readonly conversation?: ConversationSliceInput;
}

export interface PreparedSessionIsolation {
  readonly identitySnapshot: FrozenAgentIdentitySnapshot;
  readonly vaultTrustScope: ResolvedVaultTrustScope;
  readonly conversationSlice: ResolvedConversationSlice;
  readonly contextScopeHash: string;
  readonly custodyFenceKey: string;
  readonly envelope?: AgentContextIsolationEnvelope;
}

const VAULT_LOCK_KEY_PREFIX = 'vault_shadow_lock:';
export const SESSION_IDENTITY_SNAPSHOT_KEY_PREFIX = 'exec_snapshot:';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val);
    }
  }
  return obj;
}

function stripWin32ExtendedPrefix(rawPath: string): { path: string; hadWinPrefix: boolean } {
  if (/^(?:\\\\|\/\/)\?(?:\\|\/)UNC(?:\\|\/)/i.test(rawPath)) {
    return { path: `\\\\${rawPath.slice(8).replace(/\//g, '\\')}`, hadWinPrefix: true };
  }
  if (/^(?:\\\\|\/\/)[?.](?:\\|\/)[A-Za-z]:(?:\\|\/|$)/.test(rawPath)) {
    return { path: rawPath.slice(4).replace(/\//g, '\\'), hadWinPrefix: true };
  }
  return { path: rawPath, hadWinPrefix: false };
}

function isWindowsPath(rawPath: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(rawPath) || rawPath.startsWith('\\\\') || rawPath.startsWith('//');
}

/**
 * Normalizes Windows or POSIX paths deterministically across host platforms so parent/descendant
 * overlap checks work consistently for both Windows (`C:\...`, `\\?\C:\...`, `\\.\C:\...`, `\\?\UNC\...`)
 * and POSIX (`/...`) worktrees.
 */
export function normalizeExecutionPath(rawPath: string): { normalized: string; win32: boolean } {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new ContextIsolationError('INVALID_INPUT', 'Worktree execution path must be a non-empty string without NUL bytes');
  }
  const stripped = stripWin32ExtendedPrefix(trimmed);
  if (stripped.hadWinPrefix || isWindowsPath(stripped.path)) {
    const winInput = stripped.path.replace(/\//g, '\\');
    const resolved = path.win32.resolve(winInput).replace(/[\\/]+$/, '');
    const rootNormalized = /^[A-Za-z]:$/.test(resolved) ? `${resolved}\\` : resolved;
    return { normalized: rootNormalized.toLowerCase(), win32: true };
  }
  if (!trimmed.startsWith('/')) {
    throw new ContextIsolationError('INVALID_INPUT', `Worktree execution path must be absolute: ${rawPath}`);
  }
  const resolved = path.posix.resolve(trimmed);
  return { normalized: resolved === '/' ? '/' : resolved.replace(/\/+$/, ''), win32: false };
}

/** Returns true when two normalized paths are identical or one is an ancestor directory of the other. */
export function pathsOverlap(rawA: string, rawB: string): boolean {
  const a = normalizeExecutionPath(rawA);
  const b = normalizeExecutionPath(rawB);
  if (a.win32 !== b.win32) return false;
  if (a.normalized === b.normalized) return true;
  const sep = a.win32 ? '\\' : '/';
  const aPrefix = a.normalized.endsWith(sep) ? a.normalized : `${a.normalized}${sep}`;
  const bPrefix = b.normalized.endsWith(sep) ? b.normalized : `${b.normalized}${sep}`;
  return b.normalized.startsWith(aPrefix) || a.normalized.startsWith(bPrefix);
}

/** Captures an immutable identity snapshot so later PersistentAgent edits never mutate running sessions. */
export function captureAgentIdentitySnapshot(agent: PersistentAgent): FrozenAgentIdentitySnapshot {
  const roleDefaultsCopy = structuredClone(agent.roleDefaults);
  return deepFreeze({
    agentId: agent.id,
    handle: agent.handle,
    displayName: agent.displayName,
    configVersion: agent.configVersion,
    persona: agent.persona,
    personaHash: sha256Hex(agent.persona),
    roleDefaults: roleDefaultsCopy,
    trustTier: agent.trustTier,
    readOnlyDuringTurn: true as const,
  });
}

/** Persists a canonical frozen AgentIdentitySnapshot under `metadata` (`exec_snapshot:<sessionId>`). */
export function saveSessionIdentitySnapshot(rawDb: DatabaseSync, sessionId: string, snapshot: FrozenAgentIdentitySnapshot): void {
  rawDb
    .prepare('INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(`${SESSION_IDENTITY_SNAPSHOT_KEY_PREFIX}${sessionId}`, JSON.stringify(snapshot));
}

/** Reads a persisted frozen AgentIdentitySnapshot from `metadata` (`exec_snapshot:<sessionId>`). */
export function readSessionIdentitySnapshot(rawDb: DatabaseSync, sessionId: string): FrozenAgentIdentitySnapshot | undefined {
  const row = rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get(`${SESSION_IDENTITY_SNAPSHOT_KEY_PREFIX}${sessionId}`) as { value: string } | undefined;
  if (!row) return undefined;
  return deepFreeze(JSON.parse(row.value) as FrozenAgentIdentitySnapshot);
}

/** Computes a deterministic SHA-256 context scope hash isolating conversation/thread/worktree slices. */
export function computeContextScopeHash(params: {
  readonly agentId: string;
  readonly conversationId?: string;
  readonly threadId?: string;
  readonly cursorSeq: number;
  readonly provider: AllowedBackend;
  readonly normalizedCwd: string;
}): string {
  return sha256Hex(
    JSON.stringify({
      agentId: params.agentId,
      conversationId: params.conversationId ?? null,
      threadId: params.threadId ?? null,
      cursorSeq: params.cursorSeq,
      provider: params.provider,
      cwd: params.normalizedCwd,
    }),
  );
}

/**
 * Enforces the 5-way concurrency and context isolation boundary across SQLite `execution_sessions`
 * and `metadata` locks inside the caller's `BEGIN IMMEDIATE` transaction.
 */
export class AgentContextIsolator {
  prepareAndEnforce(db: DatabaseSync, input: IsolationPreparationInput): PreparedSessionIsolation {
    const acquireLocks = input.acquireLocks ?? true;
    const identitySnapshot = captureAgentIdentitySnapshot(input.agent);
    const { normalized: normalizedCwd } = normalizeExecutionPath(input.cwd);
    const vaultTrustScope = this.resolveAndLockVaultTrust(db, { ...input, acquireLocks });
    const conversationSlice = this.buildConversationSlice(input, normalizedCwd);

    if (acquireLocks) {
      this.assertWorktreeExecutionFence(db, {
        sessionId: input.sessionId,
        worktreeId: input.worktreeId,
        cwd: input.cwd,
        access: input.access,
        hostId: input.hostId,
        fencingEpoch: input.fencingEpoch,
      });

      this.assertProviderSessionExclusive(db, {
        provider: input.provider,
        providerSessionId: input.providerSessionId,
        executionSessionId: input.sessionId,
        allowConcurrentProviderTurn: input.allowConcurrentProviderTurn,
      });
    }

    const custodyFenceKey = `fence:${sha256Hex(`${input.hostId}:${normalizedCwd}:${input.access}`).slice(0, 24)}`;
    let envelope: AgentContextIsolationEnvelope | undefined;

    if (conversationSlice.conversationId) {
      envelope = AgentContextIsolationEnvelopeSchema.parse({
        agentIdentitySnapshot: {
          agentId: identitySnapshot.agentId,
          handle: identitySnapshot.handle,
          displayName: identitySnapshot.displayName,
          configVersion: identitySnapshot.configVersion,
          personaHash: identitySnapshot.personaHash,
          readOnlyDuringTurn: true,
        },
        vaultTrustScope: {
          ...(vaultTrustScope.projectId ? { projectId: vaultTrustScope.projectId } : {}),
          trustTier: vaultTrustScope.trustTier,
          readAllowed: vaultTrustScope.readAllowed,
          directWriteAllowed: vaultTrustScope.directWriteAllowed,
          allowedNotesOrPaths: [...vaultTrustScope.allowedNotesOrPaths],
          auditSessionId: vaultTrustScope.auditSessionId,
        },
        conversationSlice: {
          conversationId: conversationSlice.conversationId,
          ...(conversationSlice.threadId ? { threadId: conversationSlice.threadId } : {}),
          lastIncludedSeq: conversationSlice.lastIncludedSeq,
          stoppedThroughSeq: conversationSlice.stoppedThroughSeq,
          unseenFromSeq: conversationSlice.unseenFromSeq,
          projectedMessageCount: conversationSlice.projectedMessageCount,
          scopeFilterHash: conversationSlice.scopeFilterHash,
        },
        worktreeExecutionFence: {
          ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
          cwd: input.cwd,
          access: input.access,
          custodyFenceKey,
          writerLocked: input.access === 'write',
          hostId: input.hostId,
          fencingEpoch: input.fencingEpoch,
        },
        providerSessionBinding: {
          provider: input.provider,
          ...(input.providerSessionId ? { providerSessionId: input.providerSessionId } : {}),
          executionSessionId: input.sessionId,
          turnQueueExclusive: true,
        },
      });
    }

    return deepFreeze({
      identitySnapshot,
      vaultTrustScope,
      conversationSlice,
      contextScopeHash: conversationSlice.contextScopeHash,
      custodyFenceKey,
      ...(envelope ? { envelope } : {}),
    });
  }

  resolveAndLockVaultTrust(db: DatabaseSync, input: IsolationPreparationInput): ResolvedVaultTrustScope {
    const mode: VaultTrustMode = input.vaultTrust?.mode ?? 'read_only';
    const directWriteAllowed = mode === 'direct_write_shadow';
    if (directWriteAllowed && input.agent.trustTier !== 'trusted') {
      throw new ContextIsolationError('INVALID_INPUT', `direct_write_shadow requires agent trustTier === "trusted" (got "${input.agent.trustTier}")`);
    }

    const rawRoot = input.vaultTrust?.vaultRoot ?? input.vaultTrust?.projectId ?? 'default_vault';
    const vaultKey = input.vaultTrust?.vaultRoot ? normalizeExecutionPath(input.vaultTrust.vaultRoot).normalized : rawRoot;

    if (directWriteAllowed && (input.acquireLocks ?? true)) {
      const lockKey = `${VAULT_LOCK_KEY_PREFIX}${vaultKey}`;
      const existing = db.prepare('SELECT value FROM metadata WHERE key = ?').get(lockKey) as { value: string } | undefined;
      if (existing) {
        const parsed = JSON.parse(existing.value) as { sessionId: string };
        if (parsed.sessionId !== input.sessionId) {
          const activeRow = db
            .prepare("SELECT id FROM execution_sessions WHERE id = ? AND custody_state IN ('reserved', 'owned', 'cleanup_pending', 'uncertain')")
            .get(parsed.sessionId) as { id: string } | undefined;
          if (activeRow) {
            throw new ContextIsolationError('VAULT_WRITE_CONFLICT', `Vault direct_write_shadow already held by active session ${parsed.sessionId} for ${vaultKey}`);
          }
        }
      }
      db.prepare('INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
        lockKey,
        JSON.stringify({ sessionId: input.sessionId, vaultKey }),
      );
    }

    return {
      ...(input.vaultTrust?.vaultRoot ? { vaultRoot: input.vaultTrust.vaultRoot } : {}),
      ...(input.vaultTrust?.projectId ? { projectId: input.vaultTrust.projectId } : {}),
      trustTier: input.agent.trustTier,
      mode,
      readAllowed: true,
      directWriteAllowed,
      allowedNotesOrPaths: [...(input.vaultTrust?.allowedNotesOrPaths ?? [])],
      auditSessionId: input.sessionId,
    };
  }

  releaseVaultTrustLocksForSession(db: DatabaseSync, sessionId: string): void {
    const rows = db.prepare('SELECT key, value FROM metadata WHERE key LIKE ?').all(`${VAULT_LOCK_KEY_PREFIX}%`) as Array<{ key: string; value: string }>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.value) as { sessionId?: string };
        if (parsed.sessionId === sessionId) {
          db.prepare('DELETE FROM metadata WHERE key = ?').run(row.key);
        }
      } catch {
        // Ignore non-JSON metadata rows outside this namespace.
      }
    }
  }

  buildConversationSlice(input: IsolationPreparationInput, normalizedCwd: string): ResolvedConversationSlice {
    const cursorSeq = input.conversation?.cursorSeq ?? 0;
    const stoppedThroughSeq = input.conversation?.stoppedThroughSeq ?? cursorSeq;
    const unseenFromSeq = input.conversation?.unseenFromSeq ?? stoppedThroughSeq;
    const projectedMessageCount = input.conversation?.projectedMessageCount ?? 0;
    if (unseenFromSeq < stoppedThroughSeq) {
      throw new ContextIsolationError('INVALID_INPUT', 'conversationSlice unseenFromSeq cannot precede stoppedThroughSeq');
    }

    const scopeFilterHash = sha256Hex(
      JSON.stringify({
        agentId: input.agent.id,
        conversationId: input.conversation?.conversationId ?? null,
        threadId: input.conversation?.threadId ?? null,
        stoppedThroughSeq,
        unseenFromSeq,
      }),
    );
    const contextScopeHash = computeContextScopeHash({
      agentId: input.agent.id,
      conversationId: input.conversation?.conversationId,
      threadId: input.conversation?.threadId,
      cursorSeq,
      provider: input.provider,
      normalizedCwd,
    });

    return {
      ...(input.conversation?.conversationId ? { conversationId: input.conversation.conversationId } : {}),
      ...(input.conversation?.threadId ? { threadId: input.conversation.threadId } : {}),
      cursorSeq,
      lastIncludedSeq: cursorSeq,
      stoppedThroughSeq,
      unseenFromSeq,
      projectedMessageCount,
      scopeFilterHash,
      contextScopeHash,
    };
  }

  assertWorktreeExecutionFence(db: DatabaseSync, fence: WorktreeFenceInput): void {
    normalizeExecutionPath(fence.cwd);
    if (fence.access !== 'write') return;

    const activeWriters = db
      .prepare("SELECT id, cwd, custody_state FROM execution_sessions WHERE id != ? AND access = 'write' AND custody_state IN ('reserved', 'owned', 'cleanup_pending', 'uncertain')")
      .all(fence.sessionId) as Array<{ id: string; cwd: string; custody_state: string }>;

    for (const row of activeWriters) {
      if (pathsOverlap(fence.cwd, row.cwd)) {
        throw new ContextIsolationError(
          'CONFLICT',
          `Worktree write fence conflict: ${fence.cwd} overlaps active write session ${row.id} (${row.cwd}, custody=${row.custody_state})`,
        );
      }
    }
  }

  assertProviderSessionExclusive(db: DatabaseSync, binding: ProviderBindingInput): void {
    if (!binding.providerSessionId || binding.allowConcurrentProviderTurn) return;

    const conflict = db
      .prepare("SELECT id FROM execution_sessions WHERE id != ? AND provider = ? AND provider_session_id = ? AND custody_state IN ('reserved', 'owned', 'cleanup_pending', 'uncertain') LIMIT 1")
      .get(binding.executionSessionId, binding.provider, binding.providerSessionId) as { id: string } | undefined;

    if (conflict) {
      throw new ContextIsolationError(
        'PROVIDER_SESSION_BUSY',
        `Provider session (${binding.provider}, ${binding.providerSessionId}) is already bound to active execution session ${conflict.id}`,
      );
    }
  }
}
