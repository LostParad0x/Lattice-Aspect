import fs from 'node:fs';
import path from 'node:path';
import { effectiveAccess, effectiveApprovals, runsTrusted } from '../../../shared/access.js';
import { localRuntimeOf } from '../../../shared/local-runtimes.js';
import type { ManagedAction, ManagedConfig, ManagedSession, PendingRequest } from '../../../shared/unified.js';
import {
  PROVIDER_V3_CONTRACT_VERSION,
  assertProviderId,
  isRetiredProvider,
  type ConfinementMode,
  type LocalSubBackend,
  type SessionDescriptor,
} from './contract.js';

export interface MigratedTurnRecord {
  readonly actionId: string;
  readonly key: string;
  readonly kind: ManagedAction['kind'];
  readonly delivery: ManagedAction['delivery'];
  readonly stage?: ManagedAction['stage'];
  readonly generation?: string;
  readonly nativeTurnId?: string;
  readonly text?: string;
  readonly error?: string;
  readonly failureCode?: string;
  readonly terminalResult?: ManagedAction['terminalResult'];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messageOrigin?: ManagedAction['messageOrigin'];
  readonly dispatchId?: string;
}

export interface MigratedPendingMessage {
  readonly actionId: string;
  readonly key: string;
  readonly delivery: 'pending' | 'held';
  readonly text: string;
  readonly failureCode?: string;
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messageOrigin?: ManagedAction['messageOrigin'];
  readonly dispatchId?: string;
  readonly restoredAt?: string;
}

export interface MigratedSessionDescriptor extends SessionDescriptor {
  readonly nativeTurnId?: string;
  readonly activeAction?: string;
  readonly execution: ManagedSession['execution'];
  /** Every preserved historical or in-flight v1 turn for this session (never dropped during migration). */
  readonly turns: readonly MigratedTurnRecord[];
  /** Preserved unsent v1 pending queue messages (delivery === 'pending'). */
  readonly pendingMessages: readonly MigratedPendingMessage[];
  /** Preserved held v1 messages (delivery === 'held' or paused pending messages). */
  readonly heldMessages: readonly MigratedPendingMessage[];
  /** Preserved v1 pending approval/question requests for this session. */
  readonly pendingRequests: readonly PendingRequest[];
}

export interface MigrateLegacySessionOptions {
  /** Relative or absolute path root for `data/local-conversations/<id>.json` references (read-only metadata only). */
  readonly localConversationsDir?: string;
  /** Optional plain account identity metadata string (Requirement #6 — never credentials or profile paths). */
  readonly accountIdentity?: string;
  /** V1 actions (`state.managed.actions`) for this session (filtered by `session.id`); never mutated. */
  readonly actions?: readonly ManagedAction[];
  /** V1 pending requests (`state.managed.requests`) for this session (filtered by `session.id`); never mutated. */
  readonly requests?: readonly PendingRequest[];
}

export type LegacyMigrationResult =
  | {
      readonly ok: true;
      readonly descriptor: MigratedSessionDescriptor;
      readonly turns: readonly MigratedTurnRecord[];
      readonly pendingMessages: readonly MigratedPendingMessage[];
      readonly heldMessages: readonly MigratedPendingMessage[];
      readonly pendingRequests: readonly PendingRequest[];
    }
  | {
      readonly ok: false;
      readonly code: 'RETIRED_BACKEND' | 'UNSUPPORTED_BACKEND';
      readonly legacyId: string;
      readonly legacyProvider: string;
      readonly reason: string;
      readonly legacyConversationFile: string;
    };

function cloneConfig(config: ManagedConfig): ManagedConfig {
  return structuredClone(config);
}

function resolveLegacyConversationFile(sessionId: string, dir?: string): string {
  const safeName = `${sessionId}.json`;
  if (!dir) {
    return `data/local-conversations/${safeName}`;
  }
  return path.join(dir, safeName);
}

function readLegacyLocalTurns(legacyConversationFile: string): MigratedTurnRecord[] {
  try {
    if (!path.isAbsolute(legacyConversationFile) || !fs.existsSync(legacyConversationFile)) return [];
    const parsed = JSON.parse(fs.readFileSync(legacyConversationFile, 'utf8')) as {
      turns?: Array<{ actionId?: string; state?: string; at?: string }>;
      messages?: Array<{ role?: string; content?: unknown }>;
    };
    if (!Array.isArray(parsed.turns)) return [];
    const userTexts = Array.isArray(parsed.messages)
      ? parsed.messages
        .filter((m) => m && m.role === 'user' && typeof m.content === 'string')
        .map((m) => m.content as string)
      : [];
    const out: MigratedTurnRecord[] = [];
    for (let i = 0; i < parsed.turns.length; i += 1) {
      const t = parsed.turns[i];
      if (!t || typeof t.actionId !== 'string') continue;
      const state = t.state === 'finished' || t.state === 'failed' || t.state === 'interrupted' ? t.state : 'unknown';
      const at = typeof t.at === 'string' ? t.at : new Date(0).toISOString();
      out.push({
        actionId: t.actionId,
        key: `local-turn:${t.actionId}`,
        kind: 'send',
        delivery: state === 'finished' ? 'acknowledged' : state === 'failed' ? 'failed' : state === 'interrupted' ? 'cancelled' : 'unknown',
        stage: 'terminal',
        ...(userTexts[i] !== undefined ? { text: userTexts[i] } : {}),
        terminalResult: { state },
        createdAt: at,
        updatedAt: at,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function inferConfinementMode(session: ManagedSession): ConfinementMode {
  if (runsTrusted(session.provider, session.config)) {
    return 'trusted';
  }
  const access = effectiveAccess(session.provider, {
    access: session.config.access,
    localRuntime: session.config.localRuntime,
  });
  if (access === 'standard') {
    return 'standard-local';
  }
  const approvals = effectiveApprovals(session.provider, session.config);
  if (session.config.policy === 'review' && approvals !== 'trusted') {
    return 'read-only';
  }
  return 'project-restricted';
}

/**
 * Lossless, strictly read-only conversion of a v1 `ManagedSession` record (with its v1 turns,
 * pending/held messages, and pending requests) into a v3 `MigratedSessionDescriptor`.
 * - NEVER mutates the input `ManagedSession`, `actions`, `requests`, or any v1 JSON file on disk.
 * - Preserves `id`, `provider`, `localBackend`, `cwd`, `binding.nativeId`, `binding.hostTools`,
 *   `accountIdentity`, `turns`, `pendingMessages`, `heldMessages`, `pendingRequests`,
 *   and the `data/local-conversations/<id>.json` reference.
 * - Durable user conversations always migrate with `visibility: 'durable'` (Requirement #5).
 * - Retired `'cursor'` sessions are refused fail-closed (`RETIRED_BACKEND`) while preserving the
 *   read-only historical conversation file reference.
 */
export function migrateLegacySession(
  session: Readonly<ManagedSession> & { readonly accountIdentity?: string },
  options: MigrateLegacySessionOptions = {},
): LegacyMigrationResult {
  const legacyConversationFile = resolveLegacyConversationFile(session.id, options.localConversationsDir);

  if (isRetiredProvider(session.provider)) {
    return {
      ok: false,
      code: 'RETIRED_BACKEND',
      legacyId: session.id,
      legacyProvider: String(session.provider),
      reason: `Legacy session '${session.id}' uses permanently removed provider '${session.provider}' and cannot migrate to live v3 execution.`,
      legacyConversationFile,
    };
  }

  let provider;
  try {
    provider = assertProviderId(session.provider, 'legacy session provider');
  } catch (err) {
    return {
      ok: false,
      code: 'UNSUPPORTED_BACKEND',
      legacyId: session.id,
      legacyProvider: String(session.provider),
      reason: err instanceof Error ? err.message : `Unsupported provider '${String(session.provider)}'.`,
      legacyConversationFile,
    };
  }

  const localBackend: LocalSubBackend | undefined =
    provider === 'local' ? localRuntimeOf(session.config) : undefined;
  const accountIdentity = options.accountIdentity ?? session.accountIdentity;

  const sessionActions = (options.actions ?? []).filter((a) => a.sessionId === session.id);
  const turns: MigratedTurnRecord[] = [];
  const pendingMessages: MigratedPendingMessage[] = [];
  const heldMessages: MigratedPendingMessage[] = [];
  const seenTurnIds = new Set<string>();

  for (const action of sessionActions) {
    if (action.kind === 'send' && action.delivery === 'pending') {
      const msg: MigratedPendingMessage = {
        actionId: action.id,
        key: action.key,
        delivery: 'pending',
        text: action.text ?? '',
        ...(action.failureCode ? { failureCode: action.failureCode } : {}),
        ...(action.error ? { error: action.error } : {}),
        createdAt: action.createdAt,
        updatedAt: action.updatedAt,
        ...(action.messageOrigin ? { messageOrigin: action.messageOrigin } : {}),
        ...(action.dispatchId ? { dispatchId: action.dispatchId } : {}),
        ...(action.restoredAt ? { restoredAt: action.restoredAt } : {}),
      };
      pendingMessages.push(msg);
      if (action.failureCode === 'PAUSED') {
        heldMessages.push(msg);
      }
      continue;
    }

    if (action.kind === 'send' && action.delivery === 'held') {
      heldMessages.push({
        actionId: action.id,
        key: action.key,
        delivery: 'held',
        text: action.text ?? '',
        ...(action.failureCode ? { failureCode: action.failureCode } : {}),
        ...(action.error ? { error: action.error } : {}),
        createdAt: action.createdAt,
        updatedAt: action.updatedAt,
        ...(action.messageOrigin ? { messageOrigin: action.messageOrigin } : {}),
        ...(action.dispatchId ? { dispatchId: action.dispatchId } : {}),
        ...(action.restoredAt ? { restoredAt: action.restoredAt } : {}),
      });
      continue;
    }

    seenTurnIds.add(action.id);
    turns.push({
      actionId: action.id,
      key: action.key,
      kind: action.kind,
      delivery: action.delivery,
      ...(action.stage ? { stage: action.stage } : {}),
      ...(action.generation ? { generation: action.generation } : {}),
      ...(action.nativeTurnId ? { nativeTurnId: action.nativeTurnId } : {}),
      ...(action.text !== undefined ? { text: action.text } : {}),
      ...(action.error !== undefined ? { error: action.error } : {}),
      ...(action.failureCode ? { failureCode: action.failureCode } : {}),
      ...(action.terminalResult ? { terminalResult: structuredClone(action.terminalResult) } : {}),
      createdAt: action.createdAt,
      updatedAt: action.updatedAt,
      ...(action.messageOrigin ? { messageOrigin: action.messageOrigin } : {}),
      ...(action.dispatchId ? { dispatchId: action.dispatchId } : {}),
    });
  }

  // If migrating a Local · Strata session with a read-only conversation file on disk, include any recorded turns not already present.
  if (localBackend === 'strata' && options.localConversationsDir) {
    const fileTurns = readLegacyLocalTurns(
      resolveLegacyConversationFile(session.binding.nativeId ?? session.id, options.localConversationsDir),
    );
    for (const ft of fileTurns) {
      if (!seenTurnIds.has(ft.actionId)) {
        seenTurnIds.add(ft.actionId);
        turns.push(ft);
      }
    }
  }

  const pendingRequests = (options.requests ?? [])
    .filter((r) => r.sessionId === session.id)
    .map((r) => structuredClone(r));

  const descriptor: MigratedSessionDescriptor = {
    version: PROVIDER_V3_CONTRACT_VERSION,
    sessionId: session.id,
    provider,
    ...(localBackend ? { localBackend } : {}),
    cwd: session.cwd,
    visibility: 'durable',
    confinement: inferConfinementMode(session),
    ...(accountIdentity ? { accountIdentity } : {}),
    title: session.title,
    ...(session.projectId ? { projectId: session.projectId } : {}),
    binding: {
      ...(session.binding.nativeId ? { nativeId: session.binding.nativeId } : {}),
      ...(session.binding.hostTools ? { hostTools: [...session.binding.hostTools] } : {}),
      ...(session.binding.parentThreadId ? { parentThreadId: session.binding.parentThreadId } : {}),
      ...(session.binding.forkedFromId ? { forkedFromId: session.binding.forkedFromId } : {}),
      ...(session.binding.abandonedNativeIds ? { abandonedNativeIds: [...session.binding.abandonedNativeIds] } : {}),
      ...(session.binding.ownerMcp ? { ownerMcp: true as const } : {}),
    },
    config: cloneConfig(session.config),
    ...(session.attachmentRoots ? { attachmentRoots: [...session.attachmentRoots] } : {}),
    ...(session.compactedAt ? { compactedAt: session.compactedAt } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
    legacyConversationFile,
    ...(session.nativeTurnId ? { nativeTurnId: session.nativeTurnId } : {}),
    ...(session.activeAction ? { activeAction: session.activeAction } : {}),
    execution: session.execution,
    turns,
    pendingMessages,
    heldMessages,
    pendingRequests,
  };

  return {
    ok: true,
    descriptor,
    turns,
    pendingMessages,
    heldMessages,
    pendingRequests,
  };
}

export function migrateLegacySessions(
  sessions: ReadonlyArray<Readonly<ManagedSession> & { readonly accountIdentity?: string }>,
  options: MigrateLegacySessionOptions = {},
): {
  readonly migrated: readonly MigratedSessionDescriptor[];
  readonly rejected: ReadonlyArray<Extract<LegacyMigrationResult, { ok: false }>>;
} {
  const migrated: MigratedSessionDescriptor[] = [];
  const rejected: Array<Extract<LegacyMigrationResult, { ok: false }>> = [];
  for (const session of sessions) {
    const res = migrateLegacySession(session, options);
    if (res.ok) migrated.push(res.descriptor);
    else rejected.push(res);
  }
  return { migrated, rejected };
}
