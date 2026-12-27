import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentContextIsolationEnvelopeSchema } from '../../shared/runtime-contract-v2.js';
import { LatticeDb } from '../db/lattice-db.js';
import {
  captureAgentIdentitySnapshot,
  normalizeExecutionPath,
  pathsOverlap,
  saveSessionIdentitySnapshot,
} from './context-isolation.js';
import { AgentRegistry, AgentRegistryError, type CustodyReleaseConfirmation } from './registry.js';

const tempDirs: string[] = [];
const dbs: LatticeDb[] = [];

function makeRegistry(): { db: LatticeDb; registry: AgentRegistry; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-registry-test-'));
  tempDirs.push(dir);
  const db = LatticeDb.open(dir);
  dbs.push(db);
  return { db, registry: new AgentRegistry(db), dir };
}

function makeConfirmation(
  session: { readonly id: string; readonly fencingEpoch: number },
  overrides: Partial<CustodyReleaseConfirmation> = {},
): CustodyReleaseConfirmation {
  return {
    sessionId: session.id,
    fencingEpoch: session.fencingEpoch,
    source: 'verified_exit',
    verifiedBy: 'custody-verifier',
    confirmedAt: new Date().toISOString(),
    ...overrides,
  };
}

function expectRegistryCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AgentRegistryError);
  expect((caught as AgentRegistryError).code).toBe(code);
}

afterEach(() => {
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AgentRegistry and 5-way context isolation', () => {
  it('supports >= 2 concurrent isolated ExecutionSessions under one PersistentAgent with distinct frozen snapshots, vault scopes, and provider bindings', () => {
    const { registry } = makeRegistry();
    const agent = registry.createAgent({
      handle: 'builder-one',
      displayName: 'Builder One',
      hue: 210,
      persona: 'Focused implementation agent.',
      roleDefaults: {
        role: 'edit',
        policy: 'workspace',
        access: 'restricted',
        network: 'off',
      },
      trustTier: 'trusted',
      preferredProvider: 'claude',
    });

    expect(agent.configVersion).toBe(1);
    expect(agent.status).toBe('active');

    const sessA = registry.createSession({
      agentId: agent.id,
      projectId: 'proj_alpha',
      hostId: 'host_local',
      worktreeId: 'wt_a',
      cwd: 'C:\\Worktrees\\proj-alpha\\wt-a',
      provider: 'claude',
      providerSessionId: 'claude-sess-1',
      access: 'write',
      fencingEpoch: 1,
      custodyState: 'owned',
      state: 'running',
      vaultTrust: {
        vaultRoot: 'C:\\Vaults\\alpha',
        projectId: 'proj_alpha',
        mode: 'direct_write_shadow',
        allowedNotesOrPaths: ['03 - Projects/Alpha.md'],
      },
      conversation: {
        conversationId: 'conv_alpha',
        threadId: 'thread_a',
        cursorSeq: 12,
        stoppedThroughSeq: 10,
        unseenFromSeq: 12,
        projectedMessageCount: 12,
      },
    });

    const sessB = registry.createSession({
      agentId: agent.id,
      projectId: 'proj_beta',
      hostId: 'host_local',
      worktreeId: 'wt_b',
      cwd: 'C:\\Worktrees\\proj-alpha\\wt-b',
      provider: 'codex',
      providerSessionId: 'codex-sess-1',
      access: 'write',
      fencingEpoch: 2,
      custodyState: 'owned',
      state: 'running',
      vaultTrust: {
        vaultRoot: 'C:\\Vaults\\beta',
        projectId: 'proj_beta',
        mode: 'read_only',
      },
      conversation: {
        conversationId: 'conv_beta',
        threadId: 'thread_b',
        cursorSeq: 4,
        stoppedThroughSeq: 4,
        unseenFromSeq: 4,
        projectedMessageCount: 4,
      },
    });

    // Separate frozen identity snapshots (immutable across later updateAgent calls).
    expect(sessA.isolation.identitySnapshot).not.toBe(sessB.isolation.identitySnapshot);
    expect(Object.isFrozen(sessA.isolation.identitySnapshot)).toBe(true);
    expect(Object.isFrozen(sessB.isolation.identitySnapshot)).toBe(true);

    // Distinct vault trust scopes and modes.
    expect(sessA.isolation.vaultTrustScope.mode).toBe('direct_write_shadow');
    expect(sessA.isolation.vaultTrustScope.directWriteAllowed).toBe(true);
    expect(sessA.isolation.vaultTrustScope.auditSessionId).toBe(sessA.id);
    expect(sessB.isolation.vaultTrustScope.mode).toBe('read_only');
    expect(sessB.isolation.vaultTrustScope.directWriteAllowed).toBe(false);
    expect(sessB.isolation.vaultTrustScope.auditSessionId).toBe(sessB.id);

    // Distinct provider session bindings and conversation slices (full room message-history leakage is tested when WP-3 adds the message store).
    const envA = AgentContextIsolationEnvelopeSchema.parse(sessA.isolation.envelope);
    const envB = AgentContextIsolationEnvelopeSchema.parse(sessB.isolation.envelope);
    expect(envA.providerSessionBinding.provider).toBe('claude');
    expect(envA.providerSessionBinding.providerSessionId).toBe('claude-sess-1');
    expect(envA.providerSessionBinding.executionSessionId).toBe(sessA.id);
    expect(envB.providerSessionBinding.provider).toBe('codex');
    expect(envB.providerSessionBinding.providerSessionId).toBe('codex-sess-1');
    expect(envB.providerSessionBinding.executionSessionId).toBe(sessB.id);

    expect(sessA.fencingEpoch).toBe(1);
    expect(sessB.fencingEpoch).toBe(2);
    expect(sessA.contextScopeHash).not.toBe(sessB.contextScopeHash);

    registry.updateAgent(agent.id, { displayName: 'Mutated Later', persona: 'Changed prompt' });
    expect(registry.getSession(sessA.id)!.isolation.identitySnapshot.persona).toBe('Focused implementation agent.');
    expect(registry.getSession(sessB.id)!.isolation.identitySnapshot.configVersion).toBe(1);

    const active = registry.listSessionsForAgent(agent.id, { activeOnly: true });
    expect(active).toHaveLength(2);
  });

  it('normalizes Win32 extended/device/UNC prefixes and enforces worktree write fence until confirmed release', () => {
    const { registry } = makeRegistry();
    const agent = registry.createAgent({
      handle: 'worker-fence',
      displayName: 'Fence Worker',
      hue: 120,
      persona: 'Worktree fence test.',
      roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'codex',
    });

    expect(normalizeExecutionPath('\\\\?\\C:\\work\\repo\\')).toEqual(normalizeExecutionPath('C:\\work\\repo'));
    expect(normalizeExecutionPath('\\\\.\\C:\\work\\repo\\')).toEqual(normalizeExecutionPath('c:/work/repo'));
    expect(normalizeExecutionPath('\\\\?\\UNC\\Server\\Share\\wt')).toEqual(normalizeExecutionPath('\\\\server\\share\\wt'));
    expect(pathsOverlap('\\\\?\\C:\\work\\repo', 'C:\\work\\repo')).toBe(true);
    expect(pathsOverlap('\\\\.\\C:\\work\\repo', 'c:/work/repo/packages/app')).toBe(true);
    expect(pathsOverlap('/repos/app/wt-1', '/repos/app/wt-1/src')).toBe(true);
    expect(pathsOverlap('/repos/app/wt-1', '/repos/app/wt-10')).toBe(false);

    const writer = registry.createSession({
      agentId: agent.id,
      cwd: 'C:\\work\\repo',
      access: 'write',
      custodyState: 'owned',
      state: 'running',
    });

    // Extended/device prefix targeting the same folder must conflict.
    expectRegistryCode(() => {
      registry.createSession({
        agentId: agent.id,
        cwd: '\\\\?\\C:\\work\\repo',
        access: 'write',
        custodyState: 'reserved',
      });
    }, 'CONFLICT');

    expectRegistryCode(() => {
      registry.createSession({
        agentId: agent.id,
        cwd: 'C:\\work',
        access: 'write',
        custodyState: 'reserved',
      });
    }, 'CONFLICT');

    // Read session alongside active write on the same folder succeeds.
    const reader = registry.createSession({
      agentId: agent.id,
      cwd: '\\\\?\\C:\\work\\repo',
      access: 'read',
      custodyState: 'owned',
      state: 'running',
    });
    expect(reader.access).toBe('read');

    // Separate POSIX non-overlapping write session succeeds.
    const posixWriter = registry.createSession({
      agentId: agent.id,
      cwd: '/repos/app/wt-2',
      access: 'write',
      custodyState: 'owned',
      state: 'running',
    });
    expect(posixWriter.cwd).toBe('/repos/app/wt-2');

    // Confirmed custody release unlocks the folder for a new writer.
    const released = registry.releaseCustody(writer.id, makeConfirmation(writer, { evidence: 'exit=0' }));
    expect(released.custodyState).toBe('released');
    expect(released.state).toBe('stopped');

    const replacementWriter = registry.createSession({
      agentId: agent.id,
      cwd: 'C:\\work\\repo',
      access: 'write',
      custodyState: 'owned',
      state: 'running',
    });
    expect(replacementWriter.id).not.toBe(writer.id);
  });

  it('enforces fail-closed endSession -> cleanup_pending, required CustodyReleaseConfirmation, rotateProviderSession guard, and idle reactivation fence', () => {
    const { db, registry } = makeRegistry();
    const agent = registry.createAgent({
      handle: 'custody-guard',
      displayName: 'Custody Guard',
      hue: 45,
      persona: 'Fail-closed custody test.',
      roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
      trustTier: 'trusted',
      preferredProvider: 'claude',
    });

    const activeWriter = registry.createSession({
      agentId: agent.id,
      cwd: 'C:\\Worktrees\\wt-failclosed',
      provider: 'claude',
      providerSessionId: 'psess_fc_1',
      access: 'write',
      fencingEpoch: 3,
      custodyState: 'owned',
      state: 'running',
      vaultTrust: {
        vaultRoot: 'C:\\Vaults\\fc',
        mode: 'direct_write_shadow',
      },
      conversation: {
        conversationId: 'conv_fc_1',
        cursorSeq: 7,
      },
    });

    // endSession without confirmation moves active custody to cleanup_pending and STILL blocks overlapping writers & vault writes.
    const stoppedPending = registry.endSession(activeWriter.id, 'stopped');
    expect(stoppedPending.state).toBe('stopped');
    expect(stoppedPending.endedAt).toBeTruthy();
    expect(stoppedPending.custodyState).toBe('cleanup_pending');

    expectRegistryCode(() => {
      registry.createSession({
        agentId: agent.id,
        cwd: 'C:\\Worktrees\\wt-failclosed',
        access: 'write',
        custodyState: 'reserved',
      });
    }, 'CONFLICT');

    expectRegistryCode(() => {
      registry.createSession({
        agentId: agent.id,
        cwd: 'C:\\Worktrees\\wt-other',
        access: 'read',
        custodyState: 'owned',
        state: 'running',
        vaultTrust: { vaultRoot: 'C:\\Vaults\\fc', mode: 'direct_write_shadow' },
      });
    }, 'VAULT_WRITE_CONFLICT');

    // Active custody (cleanup_pending/owned/uncertain) CANNOT jump to idle — neither without proof nor with proof.
    expectRegistryCode(() => {
      registry.transitionSession(activeWriter.id, { custodyState: 'idle', state: 'idle' });
    }, 'CUSTODY_UNCONFIRMED');
    expectRegistryCode(() => {
      registry.transitionSession(activeWriter.id, {
        custodyState: 'idle',
        state: 'idle',
        custodyReleaseConfirmation: makeConfirmation(activeWriter),
      });
    }, 'INVALID_STATE_TRANSITION');

    // Impossible (state, custodyState) pairs fail with INVALID_STATE_TRANSITION.
    expectRegistryCode(() => {
      registry.transitionSession(activeWriter.id, { state: 'running', custodyState: 'released', custodyReleaseConfirmation: makeConfirmation(activeWriter) });
    }, 'INVALID_STATE_TRANSITION');

    // releaseCustody without valid confirmation (missing, wrong sessionId, or wrong fencingEpoch) fails with CUSTODY_UNCONFIRMED.
    for (const bad of [
      undefined as unknown as CustodyReleaseConfirmation,
      { sessionId: activeWriter.id, fencingEpoch: activeWriter.fencingEpoch, source: 'verified_exit', verifiedBy: '   ', confirmedAt: new Date().toISOString() },
      { sessionId: activeWriter.id, fencingEpoch: activeWriter.fencingEpoch, source: 'verified_exit', verifiedBy: 'verifier', confirmedAt: 'not-iso' },
      makeConfirmation({ id: 'exec_other_sess', fencingEpoch: activeWriter.fencingEpoch }),
      makeConfirmation({ id: activeWriter.id, fencingEpoch: activeWriter.fencingEpoch + 1 }),
    ]) {
      expectRegistryCode(() => {
        registry.releaseCustody(activeWriter.id, bad);
      }, 'CUSTODY_UNCONFIRMED');
    }

    // rotateProviderSession on unreleased custody (cleanup_pending/owned) throws CUSTODY_NOT_RELEASED unless confirmed for this session+epoch.
    expectRegistryCode(() => {
      registry.rotateProviderSession(activeWriter.id, { newProviderSessionId: 'psess_fc_2' });
    }, 'CUSTODY_NOT_RELEASED');
    expectRegistryCode(() => {
      registry.rotateProviderSession(activeWriter.id, {
        newProviderSessionId: 'psess_fc_2',
        previousCustodyConfirmation: makeConfirmation({ id: activeWriter.id, fencingEpoch: activeWriter.fencingEpoch + 99 }),
      });
    }, 'CUSTODY_UNCONFIRMED');

    // Providing previousCustodyConfirmation bound to activeWriter.id + fencingEpoch releases old custody cleanly and rotates.
    const rotated = registry.rotateProviderSession(activeWriter.id, {
      newProviderSessionId: 'psess_fc_2',
      previousCustodyConfirmation: makeConfirmation(activeWriter, { source: 'user_attested', evidence: 'confirmed clean exit' }),
    });
    expect(rotated.previousSession.custodyState).toBe('released');
    expect(rotated.session.mode).toBe('new_provider_session');
    expect(rotated.session.providerSessionId).toBe('psess_fc_2');
    expect(rotated.session.fencingEpoch).toBe(4);
    expect(rotated.session.agentId).toBe(agent.id);
    expect(rotated.session.conversationId).toBe('conv_fc_1');

    // Audit metadata recorded for custody release.
    const auditRow = db.rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(`custody_release:${activeWriter.id}`) as { value: string } | undefined;
    expect(auditRow).toBeTruthy();
    expect(JSON.parse(auditRow!.value).source).toBe('user_attested');

    // transitionSession activating an idle session on an overlapping write worktree MUST fail with CONFLICT.
    const idleSession = registry.createSession({
      agentId: agent.id,
      cwd: 'C:\\Worktrees\\wt-failclosed',
      access: 'write',
      custodyState: 'idle',
      state: 'idle',
    });
    let activateErr: unknown;
    try {
      registry.transitionSession(idleSession.id, { custodyState: 'owned', state: 'running' });
    } catch (err) {
      activateErr = err;
    }
    expect((activateErr as AgentRegistryError).code).toBe('CONFLICT');

    // Reactivating an already-released session onto an occupied write worktree MUST also fail with CONFLICT.
    let reactivateErr: unknown;
    try {
      registry.transitionSession(activeWriter.id, { custodyState: 'owned', state: 'running' });
    } catch (err) {
      reactivateErr = err;
    }
    expect((reactivateErr as AgentRegistryError).code).toBe('CONFLICT');

    // Confirm releaseCustody resolves imported 'uncertain' custody sessions too.
    registry.releaseCustody(rotated.session.id, makeConfirmation(rotated.session, { source: 'not_started' }));
    const uncertainSession = registry.createSession({
      agentId: agent.id,
      cwd: 'C:\\Worktrees\\wt-uncertain',
      access: 'write',
      custodyState: 'uncertain',
      state: 'running',
    });
    // Attempting to transition 'owned' or 'uncertain' directly to 'idle' fails even if confirmed.
    expectRegistryCode(() => {
      registry.transitionSession(uncertainSession.id, { custodyState: 'idle', state: 'idle' });
    }, 'CUSTODY_UNCONFIRMED');
    expectRegistryCode(() => {
      registry.transitionSession(uncertainSession.id, {
        custodyState: 'idle',
        state: 'idle',
        custodyReleaseConfirmation: makeConfirmation(uncertainSession, { source: 'user_attested' }),
      });
    }, 'INVALID_STATE_TRANSITION');

    const resolvedUncertain = registry.releaseCustody(uncertainSession.id, makeConfirmation(uncertainSession, { source: 'user_attested' }));
    expect(resolvedUncertain.custodyState).toBe('released');
    const afterUncertain = registry.createSession({
      agentId: agent.id,
      cwd: 'C:\\Worktrees\\wt-uncertain',
      access: 'write',
      custodyState: 'owned',
      state: 'running',
    });
    expect(afterUncertain.custodyState).toBe('owned');

    // Active 'owned' session also refuses direct jump to 'idle' (both without and with confirmation)
    expectRegistryCode(() => {
      registry.transitionSession(afterUncertain.id, { custodyState: 'idle', state: 'idle' });
    }, 'CUSTODY_UNCONFIRMED');
    expectRegistryCode(() => {
      registry.transitionSession(afterUncertain.id, {
        custodyState: 'idle',
        state: 'idle',
        custodyReleaseConfirmation: makeConfirmation(afterUncertain),
      });
    }, 'INVALID_STATE_TRANSITION');
    // Worktree lock MUST still be held after rejected idle attempt.
    expectRegistryCode(() => {
      registry.createSession({
        agentId: agent.id,
        cwd: 'C:\\Worktrees\\wt-uncertain',
        access: 'write',
        custodyState: 'reserved',
      });
    }, 'CONFLICT');
  });

  it('preserves persisted exec_snapshot personaHash across updateAgent mutations and rejects concurrent provider sessions', () => {
    const { db, registry } = makeRegistry();
    const agent = registry.createAgent({
      handle: 'mutable-agent',
      displayName: 'Original Name',
      hue: 15,
      persona: 'Original persona prompt.',
      roleDefaults: { role: 'review', policy: 'review', network: 'off' },
      trustTier: 'trusted',
      preferredProvider: 'antigravity',
    });

    const running = registry.createSession({
      agentId: agent.id,
      cwd: 'C:\\Worktrees\\snap-1',
      provider: 'antigravity',
      providerSessionId: 'agy-shared-1',
      access: 'read',
      custodyState: 'owned',
      state: 'running',
      vaultTrust: {
        vaultRoot: 'C:\\Vaults\\shared',
        mode: 'direct_write_shadow',
      },
    });

    let busyErr: unknown;
    try {
      registry.createSession({
        agentId: agent.id,
        cwd: 'C:\\Worktrees\\snap-2',
        provider: 'antigravity',
        providerSessionId: 'agy-shared-1',
        access: 'read',
        custodyState: 'reserved',
      });
    } catch (err) {
      busyErr = err;
    }
    expect((busyErr as AgentRegistryError).code).toBe('PROVIDER_SESSION_BUSY');

    // Simulate an imported session having only exec_snapshot:<id> (without session_isolation:<id>) before agent mutation.
    const originalSnapshot = captureAgentIdentitySnapshot(agent);
    const importedId = 'exec_imported_snap_1';
    db.transaction((raw) => {
      raw
        .prepare(
          'INSERT INTO execution_sessions(id, agent_id, project_id, host_id, worktree_id, cwd, provider, provider_session_id, mode, access, fencing_epoch, custody_state, state, budget_cap_usd, agent_config_version, conversation_id, thread_id, context_scope_hash, created_at, updated_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          importedId,
          agent.id,
          null,
          'host_local',
          null,
          'C:\\Worktrees\\imported-snap',
          'antigravity',
          null,
          'history_import',
          'read',
          0,
          'released',
          'stopped',
          null,
          agent.configVersion,
          null,
          null,
          originalSnapshot.personaHash,
          agent.createdAt,
          agent.updatedAt,
          agent.updatedAt,
        );
      saveSessionIdentitySnapshot(raw, importedId, originalSnapshot);
    });

    const updated = registry.updateAgent(agent.id, {
      displayName: 'Updated Name',
      persona: 'New persona prompt v2.',
      roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
    });
    expect(updated.configVersion).toBe(2);

    const reloadedRunning = registry.getSession(running.id)!;
    expect(reloadedRunning.isolation.identitySnapshot.personaHash).toBe(originalSnapshot.personaHash);
    expect(reloadedRunning.isolation.identitySnapshot.persona).toBe('Original persona prompt.');

    const reloadedImported = registry.getSession(importedId)!;
    expect(reloadedImported.isolation.identitySnapshot.personaHash).toBe(originalSnapshot.personaHash);
    expect(reloadedImported.isolation.identitySnapshot.persona).toBe('Original persona prompt.');
    expect(reloadedImported.isolation.identitySnapshot.displayName).toBe('Original Name');
  });

  it('handles pause/resume/archive, tombstone vs hard-delete, and rejects cursor everywhere', () => {
    const { registry } = makeRegistry();

    try {
      registry.createAgent({
        handle: 'bad-agent',
        displayName: 'Bad',
        hue: 0,
        persona: '',
        roleDefaults: { role: 'review', policy: 'review', network: 'off' },
        trustTier: 'standard',
        preferredProvider: 'cursor' as unknown as 'claude',
      });
    } catch (err) {
      expect((err as AgentRegistryError).code).toBe('CURSOR_REMOVED');
    }

    const unreferenced = registry.createAgent({
      handle: 'ephemeral-agent',
      displayName: 'Ephemeral',
      hue: 50,
      persona: 'No sessions.',
      roleDefaults: { role: 'test', policy: 'review', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'local',
    });

    const referenced = registry.createAgent({
      handle: 'durable-agent',
      displayName: 'Durable',
      hue: 280,
      persona: 'Has session history.',
      roleDefaults: { role: 'review', policy: 'review', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'grok',
    });

    expect(() =>
      registry.updateAgent(referenced.id, { preferredProvider: 'cursor' as unknown as 'claude' }),
    ).toThrowError(/Cursor integration is removed/);

    expect(() =>
      registry.createSession({
        agentId: referenced.id,
        cwd: 'C:\\Worktrees\\wt-cursor',
        provider: 'cursor' as unknown as 'claude',
        access: 'read',
      }),
    ).toThrowError(/Cursor integration is removed/);

    const sess = registry.createSession({
      agentId: referenced.id,
      cwd: 'C:\\Worktrees\\wt-dur',
      access: 'read',
    });
    expect(() =>
      registry.rotateProviderSession(sess.id, { newProvider: 'cursor' as unknown as 'claude' }),
    ).toThrowError(/Cursor integration is removed/);
    registry.endSession(sess.id, 'stopped', makeConfirmation(sess));

    const paused = registry.pauseAgent(referenced.id);
    expect(paused.status).toBe('paused');
    expect(() =>
      registry.createSession({ agentId: referenced.id, cwd: 'C:\\Worktrees\\wt-p', access: 'read' }),
    ).toThrowError(/non-active agent/);

    const resumed = registry.resumeAgent(referenced.id);
    expect(resumed.status).toBe('active');

    const archived = registry.archiveAgent(referenced.id);
    expect(archived.status).toBe('archived');
    expect(() =>
      registry.createSession({ agentId: referenced.id, cwd: 'C:\\Worktrees\\wt-a', access: 'read' }),
    ).toThrowError(/non-active agent/);
    expect(registry.listSessionsForAgent(referenced.id)).toHaveLength(1);

    const delUnref = registry.deleteAgent(unreferenced.id);
    expect(delUnref).toEqual({ mode: 'deleted', agentId: unreferenced.id });
    expect(registry.getAgent(unreferenced.id)).toBeUndefined();

    const delRef = registry.deleteAgent(referenced.id);
    expect(delRef.mode).toBe('tombstoned');
    expect(registry.getAgent(referenced.id)?.status).toBe('tombstoned');
    expect(registry.listAgents()).toHaveLength(0);
    expect(registry.listAgents({ includeTombstoned: true })).toHaveLength(1);
    expect(registry.listSessionsForAgent(referenced.id)).toHaveLength(1);
  });
});
