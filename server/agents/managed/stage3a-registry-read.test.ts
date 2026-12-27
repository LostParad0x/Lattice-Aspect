import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '../../../shared/unified.js';
import { createContext } from '../../app.js';
import { loadConfig } from '../../config.js';
import {
  allCandidateAgentIdsForSession,
  canonicalManagedAgentId,
  deterministicEntityId,
  formatAmbiguousAgentIdError,
  legacyLiveBridgeAgentId,
  legacyParticipantAgentId,
  legacyTeamParticipantAgentId,
  resolveAgentIdTarget,
} from '../agent-id.js';
import { AgentRegistry } from '../registry.js';
import { LatticeDb } from '../../db/lattice-db.js';
import {
  SHADOW_SESSION_META_PREFIX,
  computeManagedSessionSourceDigest,
  deterministicLegacyExecId,
  importLegacyManagedState,
  upsertSingleShadowManagedSession,
  type LegacyTeamParticipantHint,
} from '../../db/shadow-import.js';
import { LatticePersistenceOwner } from '../../db/persistence-owner.js';
import {
  createManagedWakeDispatchAdapter,
  fromPersistentAgentId,
  listAgentIdAliases,
  matchesManagedSessionAgentId,
  resolvePersistentAgentId,
  resolveSessionAgentIds,
  toLegacyPersistentAgentId,
  toPersistentAgentId,
} from '../../orchestration/v2/live-bridges.js';
import {
  AgentRegistryShadowCoordinator,
  inspectLegacyOrphanAgents,
  projectManagedSessionFromRegistry,
} from './registry-shadow.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];
const openOwners: LatticePersistenceOwner[] = [];

function makeTempDir(prefix = 'lattice-s3a-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFixtureSession(
  overrides: Partial<ManagedSession> & Pick<ManagedSession, 'id' | 'provider' | 'title'>,
): ManagedSession {
  const createdAt = overrides.createdAt ?? '2026-12-01T10:00:00.000Z';
  const updatedAt = overrides.updatedAt ?? '2026-12-01T11:00:00.000Z';
  return {
    id: overrides.id,
    key: overrides.key ?? `managed:${overrides.provider}:${overrides.id}`,
    version: 1,
    provider: overrides.provider,
    title: overrides.title,
    projectId: overrides.projectId ?? 'proj-s3a',
    cwd: overrides.cwd ?? path.join(os.tmpdir(), 's3a-repo'),
    createdBy: 'user',
    kind: 'managed',
    binding: overrides.binding ?? {
      nativeId: `native-${overrides.id}`,
      executor: 'owned-process',
      writer: 'os',
    },
    config: overrides.config ?? {
      model: 'fixture-model-a',
      effort: 'medium',
      policy: 'workspace',
      access: 'restricted',
      role: 'edit',
      network: 'off',
      approvals: 'scoped',
      tools: ['git'],
      grants: ['skills'],
      trustRuntime: true,
    },
    configVersion: overrides.configVersion ?? 1,
    connection: overrides.connection ?? 'disconnected',
    execution: overrides.execution ?? 'finished',
    outcome: overrides.outcome ?? 'unreviewed',
    createdAt,
    updatedAt,
    ...(overrides.archivedAt ? { archivedAt: overrides.archivedAt } : {}),
  };
}

function writeStateJson(dataDir: string, sessions: ManagedSession[]): void {
  const orchDir = path.join(dataDir, 'orchestration');
  fs.mkdirSync(orchDir, { recursive: true });
  fs.writeFileSync(
    path.join(orchDir, 'state.json'),
    JSON.stringify(
      {
        schemaVersion: 7,
        bootCount: 1,
        managed: {
          version: 1,
          nextSeq: 1,
          sessions,
          actions: [],
          events: [],
          requests: [],
        },
        dispatches: [],
        roles: [],
        attentionMarks: {},
        usage: {},
        associations: [],
        links: [],
        relationsRev: 0,
        updatedAt: '2026-12-01T12:00:00.000Z',
      },
      null,
      2,
    ),
    'utf8',
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openOwners.length > 0) {
    try {
      await openOwners.pop()!.close();
    } catch {
      // ignore close errors
    }
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore close errors
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Stage 3A close-first: title fidelity, hot-path list() optimization, and read-only legacy orphan handling', () => {
  it('never replaces an agent title with a scrubbed 80-character name on fresh SQLite reads and detects title changes past char 80', () => {
    const dataDir = makeTempDir('lattice-s3a-title-');
    const longTitle = 'A'.repeat(80) + ' — full untruncated suffix beyond eighty characters';
    const spacedTitle = '  Spaced Agent Title  ';
    const secretTitle = 'Builder sk-ant-api03-1234567890abcdefghijklmnop1234567890';
    const emptyTitle = '';

    const sLong = makeFixtureSession({ id: 'sess-long-title', provider: 'claude', title: longTitle });
    const sSpaced = makeFixtureSession({ id: 'sess-spaced-title', provider: 'codex', title: spacedTitle });
    const sSecret = makeFixtureSession({ id: 'sess-secret-title', provider: 'grok', title: secretTitle });
    const sEmpty = makeFixtureSession({ id: 'sess-empty-title', provider: 'local', title: emptyTitle });

    writeStateJson(dataDir, [sLong, sSpaced, sSecret, sEmpty]);
    const db = LatticeDb.open(dataDir);
    openDbs.push(db);

    const imp = importLegacyManagedState(db, { dataDir });
    expect(imp.status).toBe('completed');

    // Fresh SQLite rows MUST keep the exact live title (never truncated to 80 chars, never replaced with handle/scrubbed text).
    const pLong = projectManagedSessionFromRegistry(db, sLong);
    expect(pLong.fromRegistry).toBe(true);
    expect(pLong.stale).toBe(false);
    expect(pLong.session.title).toBe(longTitle);
    expect(pLong.session.title.length).toBeGreaterThan(80);

    const pSpaced = projectManagedSessionFromRegistry(db, sSpaced);
    expect(pSpaced.fromRegistry).toBe(true);
    expect(pSpaced.session.title).toBe(spacedTitle);

    const pSecret = projectManagedSessionFromRegistry(db, sSecret);
    expect(pSecret.fromRegistry).toBe(true);
    expect(pSecret.session.title).toBe(secretTitle);
    // SQLite agents.display_name itself MUST still be scrubbed of the secret!
    const dbDisplayRow = db.rawDb
      .prepare('SELECT display_name FROM agents WHERE id = ?')
      .get(canonicalManagedAgentId(sSecret.id)) as { display_name: string };
    expect(dbDisplayRow.display_name).not.toContain('sk-ant-api03');

    const pEmpty = projectManagedSessionFromRegistry(db, sEmpty);
    expect(pEmpty.fromRegistry).toBe(true);
    expect(pEmpty.session.title).toBe(emptyTitle);

    // Digest MUST distinguish changes after char 80 (raw title hash, not 80-char scrubbed prefix).
    const mutatedLong = { ...sLong, title: 'A'.repeat(80) + ' — DIFFERENT suffix after char 80' };
    expect(computeManagedSessionSourceDigest(mutatedLong)).not.toBe(computeManagedSessionSourceDigest(sLong));
    const pMutated = projectManagedSessionFromRegistry(db, mutatedLong);
    expect(pMutated.fromRegistry).toBe(false);
    expect(pMutated.stale).toBe(true);
    expect(pMutated.staleReason).toBe('digest_mismatch');
    expect(pMutated.session.title).toBe(mutatedLong.title);
  });

  it('eliminates 3-queries-and-hash-per-session overhead across repeated 700ms room-tick list() calls while preserving immediate freshness and stale fallback', async () => {
    const dataDir = makeTempDir('lattice-s3a-perf-');
    const sessions: ManagedSession[] = Array.from({ length: 12 }, (_, i) =>
      makeFixtureSession({
        id: `sess-tick-${i}`,
        provider: i % 2 === 0 ? 'claude' : 'codex',
        title: `Tick Agent ${i}`,
        config: {
          model: `model-${i}`,
          effort: 'medium',
          policy: i % 2 === 0 ? 'workspace' : 'review',
          access: 'restricted',
          role: i % 2 === 0 ? 'edit' : 'review',
          network: 'off',
          approvals: 'scoped',
          ...(i % 2 === 0 ? { tools: ['git' as const], grants: ['skills'] } : {}),
          trustRuntime: true,
        },
      }),
    );
    writeStateJson(dataDir, sessions);

    const owner = await LatticePersistenceOwner.open(dataDir);
    openOwners.push(owner);

    const hints = new Map<string, LegacyTeamParticipantHint>([
      ['sess-tick-0', { participantId: 'p0', teamId: 'team-tick', handle: 'tick-0', role: 'edit', color: 2 }],
    ]);
    const coord = new AgentRegistryShadowCoordinator({
      dataDir,
      getPersistence: () => owner,
      getSessions: () => sessions,
      getTeamHints: () => hints,
      registryReadEnabled: true,
    });

    const imp = coord.runStartupShadowImport();
    expect(imp?.status).toBe('completed');

    // Warm the read cache once.
    const firstPass = coord.projectSessions(sessions);
    expect(firstPass).toHaveLength(12);
    expect(firstPass[0]!.title).toBe('Tick Agent 0');
    expect(firstPass[0]!.config.tools).toEqual(['git']);
    expect(firstPass[0]!.config.grants).toEqual(['skills']);

    // Simulate 10 consecutive 700ms room ticks (120 session projections):
    // Steady-state calls MUST NOT run 3 SQLite table queries per session (which would be 360+ prepares!).
    const prepareSpy = vi.spyOn(owner.db.rawDb, 'prepare');
    for (let tick = 0; tick < 10; tick += 1) {
      const projected = coord.projectSessions(sessions);
      expect(projected).toHaveLength(12);
      expect(projected[0]!.title).toBe('Tick Agent 0');
    }
    const tableQueries = prepareSpy.mock.calls.filter(([sql]) =>
      /FROM\s+(?:agents|execution_sessions|metadata)\b/i.test(String(sql)),
    );
    expect(tableQueries.length).toBe(0);
    prepareSpy.mockRestore();

    // Immediate visibility after mutation (no restart): update session 0 and sync via managedHook().
    const hook = coord.managedHook();
    sessions[0] = {
      ...sessions[0]!,
      title: 'Tick Agent 0 Updated',
      updatedAt: '2026-12-01T12:30:00.000Z',
      config: {
        ...sessions[0]!.config,
        role: 'coordinate',
        policy: 'review',
        tools: ['git', 'node'],
        grants: ['issues', 'skills'],
      },
    };
    hook.onSessionMutation?.({ kind: 'configure', session: sessions[0]! });

    const afterMutation = hook.projectReadSessions!(sessions);
    expect(afterMutation[0]!.title).toBe('Tick Agent 0 Updated');
    expect(afterMutation[0]!.config.role).toBe('coordinate');
    expect(afterMutation[0]!.config.policy).toBe('review');
    expect(afterMutation[0]!.config.tools).toEqual(['git', 'node']);
    expect(afterMutation[0]!.config.grants).toEqual(['issues', 'skills']);

    // Immediate fallback on direct SQLite divergence (same connection UPDATE): stale data is NEVER served!
    const agent0Id = canonicalManagedAgentId(sessions[0]!.id);
    owner.db.rawDb
      .prepare("UPDATE agents SET display_name = 'Stale Corrupted Row', role_defaults_json = ? WHERE id = ?")
      .run(JSON.stringify({ role: 'test', policy: 'review', network: 'off' }), agent0Id);

    const beforeStale = coord.getReadStats();
    const afterStale = hook.projectReadSessions!(sessions);
    expect(afterStale[0]!.title).toBe('Tick Agent 0 Updated');
    expect(afterStale[0]!.config.role).toBe('coordinate');
    expect(afterStale[0]!.config.tools).toEqual(['git', 'node']);
    expect(afterStale[0]!.config.grants).toEqual(['issues', 'skills']);
    expect(coord.getReadStats().staleFallbacks).toBeGreaterThan(beforeStale.staleFallbacks);

    // Immediate fallback when SQLite is closed/unavailable.
    await owner.close();
    const afterClose = hook.projectReadSessions!(sessions);
    expect(afterClose[0]!.title).toBe('Tick Agent 0 Updated');
    expect(afterClose[0]!.config.grants).toEqual(['issues', 'skills']);
  });

  it('handles orphan rows from all 3 old ID schemes + old orchestration IDs read-only with zero writes and zero auto-merging', () => {
    const dataDir = makeTempDir('lattice-s3a-orphans-');
    const sess1 = makeFixtureSession({ id: 'sess-alpha-01', provider: 'claude', title: 'Alpha Coder' });
    const sess2 = makeFixtureSession({ id: 'sess-beta-02', provider: 'codex', title: 'Beta Reviewer' });
    writeStateJson(dataDir, [sess1, sess2]);

    const db = LatticeDb.open(dataDir);
    openDbs.push(db);

    const hint1: LegacyTeamParticipantHint = {
      participantId: 'part-alpha',
      teamId: 'team-alpha',
      handle: 'alpha-coder',
      role: 'edit',
      color: 1,
    };
    const teamHints = new Map<string, LegacyTeamParticipantHint>([[sess1.id, hint1]]);

    // Sync canonical rows first.
    upsertSingleShadowManagedSession(db, sess1, { hint: hint1 });
    upsertSingleShadowManagedSession(db, sess2);

    // Verify all 3 old ID schemes are deterministically derived.
    const canonical1 = canonicalManagedAgentId(sess1.id);
    const oldScheme1 = legacyTeamParticipantAgentId(hint1.teamId, hint1.participantId);
    const oldScheme2 = legacyParticipantAgentId(hint1.participantId);
    const oldScheme3 = legacyLiveBridgeAgentId(sess1.id);
    expect(oldScheme1).toBe(deterministicEntityId('agent', 'team:team-alpha:participant:part-alpha'));
    expect(oldScheme2).toBe(deterministicEntityId('agent', 'participant:part-alpha'));
    expect(oldScheme3).toBe('agent_sess-alpha-01');
    expect(new Set([canonical1, oldScheme1, oldScheme2, oldScheme3]).size).toBe(4);

    const candidates = allCandidateAgentIdsForSession(sess1.id, hint1);
    expect(candidates.map((c) => c.id)).toEqual([canonical1, oldScheme3, oldScheme1, oldScheme2]);
    expect(resolveSessionAgentIds(sess1.id, hint1)).toEqual([canonical1, oldScheme3, oldScheme1, oldScheme2]);

    // Plant orphan rows from all 3 old ID schemes into `agents` + an old orchestration `runs` & `mailbox` row referencing oldScheme3!
    const nowIso = '2026-12-01T09:00:00.000Z';
    const roleJson = JSON.stringify({ role: 'edit', policy: 'workspace', network: 'off' });
    db.transaction((raw) => {
      const insertAgent = raw.prepare(`
        INSERT INTO agents(
          id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
          preferred_provider, status, config_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, '', ?, 'standard', 'claude', 'active', 1, ?, ?)
      `);
      insertAgent.run(oldScheme1, 'legacy-team-orphan', 'Old Team Orphan', 100, roleJson, nowIso, nowIso);
      insertAgent.run(oldScheme2, 'legacy-part-orphan', 'Old Part Orphan', 110, roleJson, nowIso, nowIso);
      insertAgent.run(oldScheme3, 'legacy-bridge-orphan', 'Old Bridge Orphan', 120, roleJson, nowIso, nowIso);

      raw
        .prepare(
          `INSERT INTO runs(id, project_id, coordinator_agent_id, title, status, created_at, updated_at)
           VALUES ('run_legacy_1', 'proj_s3a', ?, 'Legacy Run', 'completed', ?, ?)`,
        )
        .run(oldScheme3, nowIso, nowIso);
      raw
        .prepare(
          `INSERT INTO mailbox(id, recipient_agent_id, sender_kind, sender_id, run_id, kind, payload_json, status, created_at)
           VALUES ('mail_legacy_1', ?, 'human', 'owner', 'run_legacy_1', 'peer_note', '{"text":"hello"}', 'delivered', ?)`,
        )
        .run(oldScheme3, nowIso);
    });

    const totalChangesBefore = Number(
      (db.rawDb.prepare('SELECT total_changes() AS c').get() as { c: number }).c,
    );
    const agentCountBefore = Number(
      (db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c,
    );
    expect(agentCountBefore).toBe(5); // 2 canonical + 3 legacy orphans

    // 1. Read-only orphan inspection reports all 3 old ID schemes + referenced orchestration tables.
    const orphanReport = inspectLegacyOrphanAgents(db, [sess1, sess2], teamHints);
    expect(orphanReport.orphans.map((o) => o.orphanAgentId).sort()).toEqual(
      [oldScheme1, oldScheme2, oldScheme3].sort(),
    );
    const bridgeOrphan = orphanReport.orphans.find((o) => o.orphanAgentId === oldScheme3)!;
    expect(bridgeOrphan.scheme).toBe('legacy_live_bridge');
    expect(bridgeOrphan.canonicalAgentId).toBe(canonical1);
    expect(bridgeOrphan.referencedTables).toEqual(expect.arrayContaining(['runs', 'mailbox']));

    // 2. Old orchestration ID resolution in live-bridges resolves back to live session without writing or merging.
    expect(toPersistentAgentId(sess1.id)).toBe(canonical1);
    expect(fromPersistentAgentId(oldScheme3, [sess1, sess2])?.id).toBe(sess1.id);
    expect(fromPersistentAgentId(canonical1, [sess1, sess2])?.id).toBe(sess1.id);
    // Ambiguous/distinct sessions NEVER auto-merge!
    expect(fromPersistentAgentId('agent_unknown_id', [sess1, sess2])).toBeUndefined();

    // 3. Registry read projection reads canonical row cleanly with ZERO SQLite writes and ZERO auto-merging.
    const projected = projectManagedSessionFromRegistry(db, sess1, hint1);
    expect(projected.fromRegistry).toBe(true);
    expect(projected.agent?.id).toBe(canonical1);

    // Confirm strictly ZERO writes occurred during all read/inspection/resolution calls!
    const totalChangesAfter = Number(
      (db.rawDb.prepare('SELECT total_changes() AS c').get() as { c: number }).c,
    );
    const agentCountAfter = Number(
      (db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c,
    );
    expect(totalChangesAfter).toBe(totalChangesBefore);
    expect(agentCountAfter).toBe(agentCountBefore);

    // Ensure execId mapping stays untouched.
    expect(deterministicLegacyExecId(sess1.id)).toMatch(/^exec_[a-f0-9]{16}$/);
  });

  it('refuses ambiguous legacy agent-ID matches across all 3 schemes (never silently picking first) and fails closed in wake dispatch', async () => {
    const sSpace = makeFixtureSession({ id: 'foo bar', provider: 'claude', title: 'Foo Space' });
    const sSlash = makeFixtureSession({ id: 'foo/bar', provider: 'codex', title: 'Foo Slash' });
    const sUnique = makeFixtureSession({ id: 'unique-agent-99', provider: 'local', title: 'Unique Agent' });
    const sessions = [sSpace, sSlash, sUnique];

    // Both 'foo bar' and 'foo/bar' sanitize to the exact same legacy_live_bridge ID 'agent_foo-bar'.
    expect(toLegacyPersistentAgentId(sSpace.id)).toBe('agent_foo-bar');
    expect(toLegacyPersistentAgentId(sSlash.id)).toBe('agent_foo-bar');
    expect(canonicalManagedAgentId(sSpace.id)).not.toBe(canonicalManagedAgentId(sSlash.id));

    // 1. Unique canonical, direct, and legacy_live_bridge matches return { ok: true, id, canonicalAgentId, scheme }.
    const byCanonical = resolveAgentIdTarget(canonicalManagedAgentId(sSpace.id), sessions);
    expect(byCanonical).toEqual({
      ok: true,
      id: 'foo bar',
      canonicalAgentId: canonicalManagedAgentId('foo bar'),
      scheme: 'canonical_session',
    });

    const byDirect = resolvePersistentAgentId('unique-agent-99', sessions);
    expect(byDirect.ok).toBe(true);
    if (byDirect.ok) {
      expect(byDirect.id).toBe('unique-agent-99');
      expect(byDirect.scheme).toBe('direct');
      expect(byDirect.session.id).toBe('unique-agent-99');
    }

    const byLegacyUnique = resolvePersistentAgentId('agent_unique-agent-99', sessions);
    expect(byLegacyUnique.ok).toBe(true);
    if (byLegacyUnique.ok) {
      expect(byLegacyUnique.id).toBe('unique-agent-99');
      expect(byLegacyUnique.scheme).toBe('legacy_live_bridge');
    }

    // Duplicate entries of the SAME session ID are deduplicated (never falsely reported ambiguous).
    const dedup = resolveAgentIdTarget('agent_unique-agent-99', [sUnique, sUnique]);
    expect(dedup.ok).toBe(true);

    // 2. Absent ID -> { ok: false, reason: 'not_found' }.
    expect(resolveAgentIdTarget('agent_does_not_exist', sessions)).toEqual({ ok: false, reason: 'not_found' });
    expect(resolvePersistentAgentId('   ', sessions)).toEqual({ ok: false, reason: 'not_found' });

    // 3. Ambiguous legacy_live_bridge match -> { ok: false, reason: 'ambiguous', candidates } (NEVER picks first!).
    const ambig = resolvePersistentAgentId('agent_foo-bar', sessions);
    expect(ambig.ok).toBe(false);
    if (!ambig.ok && ambig.reason === 'ambiguous') {
      expect(ambig.candidates.map((c) => c.id)).toEqual(['foo bar', 'foo/bar']);
      expect(ambig.candidates.every((c) => c.scheme === 'legacy_live_bridge')).toBe(true);
      const errText = formatAmbiguousAgentIdError('agent_foo-bar', ambig.candidates);
      expect(errText).toContain('Ambiguous agent identifier');
      expect(errText).toContain('foo bar');
      expect(errText).toContain('foo/bar');
    } else {
      expect.unreachable('Expected ambiguous resolution result');
    }
    expect(fromPersistentAgentId('agent_foo-bar', sessions)).toBeUndefined();

    // 4. Ambiguous legacy_participant match via shared participant hints across two distinct sessions -> refused!
    const sharedHints = new Map<string, { readonly teamId?: string; readonly participantId?: string }>([
      [sSpace.id, { teamId: 'team-1', participantId: 'part-shared' }],
      [sSlash.id, { teamId: 'team-2', participantId: 'part-shared' }],
    ]);
    const legacyPartId = legacyParticipantAgentId('part-shared');
    const ambigPart = resolvePersistentAgentId(legacyPartId, sessions, undefined, sharedHints);
    expect(ambigPart.ok).toBe(false);
    if (!ambigPart.ok && ambigPart.reason === 'ambiguous') {
      expect(ambigPart.candidates.map((c) => c.id)).toEqual(['foo bar', 'foo/bar']);
    } else {
      expect.unreachable('Expected ambiguous legacy_participant resolution');
    }
    // Unique legacy_team_participant resolves cleanly to the single matching session!
    const uniqueTeamPartId = legacyTeamParticipantAgentId('team-2', 'part-shared');
    const resolvedTeamPart = resolvePersistentAgentId(uniqueTeamPartId, sessions, undefined, sharedHints);
    expect(resolvedTeamPart.ok).toBe(true);
    if (resolvedTeamPart.ok) {
      expect(resolvedTeamPart.id).toBe('foo/bar');
      expect(resolvedTeamPart.scheme).toBe('legacy_team_participant');
    }

    // 5. Alias helpers preserve unambiguous aliases and never merge colliding sessions on ambiguity.
    expect(matchesManagedSessionAgentId('unique-agent-99', 'agent_unique-agent-99')).toBe(true);
    expect(listAgentIdAliases('agent_unique-agent-99', sessions)).toEqual(
      expect.arrayContaining(['agent_unique-agent-99', canonicalManagedAgentId('unique-agent-99')]),
    );
    const ambigAliases = listAgentIdAliases('agent_foo-bar', sessions);
    expect(ambigAliases).not.toContain(canonicalManagedAgentId('foo bar'));
    expect(ambigAliases).not.toContain(canonicalManagedAgentId('foo/bar'));

    // 6. Wake dispatch adapter fails closed on ambiguous legacy ID with clear diagnostic and ZERO send() calls.
    const send = vi.fn(async () => ({ ok: true }));
    const wakeAdapter = createManagedWakeDispatchAdapter({
      getManaged: () => ({ list: () => sessions, send }),
      getWakeNegotiator: () => undefined,
    });
    const wakeRes = await wakeAdapter.dispatch({
      message: {
        id: 'mail_ambig_check',
        recipientAgentId: 'agent_foo-bar',
        senderKind: 'human',
        senderId: 'owner',
        kind: 'peer_note',
        payloadJson: JSON.stringify({ text: 'Must fail closed on ambiguity' }),
        status: 'pending',
        createdAt: '2026-12-06T00:00:00.000Z',
      },
      capability: { mode: 'native_managed', lastSeenAt: '2026-12-06T00:00:00.000Z', maxBatchBytes: 65_536 },
    });
    expect(send).not.toHaveBeenCalled();
    expect(wakeRes.outcome).toBe('failed');
    expect(wakeRes.detail).toMatch(/ambiguous/i);
    expect(wakeRes.detail).toContain('foo bar');
    expect(wakeRes.detail).toContain('foo/bar');
  });

  it('invalidates cache immediately on external-connection PRAGMA data_version changes and falls back truthfully to JSON on missing, corrupt, stale, or unavailable SQLite', async () => {
    const dataDir = makeTempDir('lattice-s3a-watermark-');
    const sessA = makeFixtureSession({
      id: 'sess-wm-a',
      provider: 'claude',
      title: 'Watermark Agent A',
      config: {
        model: 'fixture-model-a',
        effort: 'medium',
        policy: 'workspace',
        access: 'restricted',
        role: 'edit',
        network: 'off',
        approvals: 'scoped',
        tools: ['git'],
        grants: ['skills'],
        trustRuntime: true,
      },
    });
    const sessB = makeFixtureSession({
      id: 'sess-wm-b',
      provider: 'codex',
      title: 'Watermark Agent B',
    });
    const sessions = [sessA, sessB];
    writeStateJson(dataDir, sessions);

    const owner = await LatticePersistenceOwner.open(dataDir);
    openOwners.push(owner);

    const hints = new Map<string, LegacyTeamParticipantHint>([
      [sessA.id, { participantId: 'p-wm-a', teamId: 'team-wm', handle: 'wm-a', role: 'edit', color: 1 }],
    ]);
    const coord = new AgentRegistryShadowCoordinator({
      dataDir,
      getPersistence: () => owner,
      getSessions: () => sessions,
      getTeamHints: () => hints,
      registryReadEnabled: true,
    });
    expect(coord.runStartupShadowImport()?.status).toBe('completed');

    // Warm caches for projectSessions(), projectSession(), and resolveHue().
    expect(coord.projectSessions(sessions)[0]!.config.role).toBe('edit');
    expect(coord.projectSession(sessA).config.role).toBe('edit');
    expect(coord.resolveHue(sessA)).toBe(241); // SLOT_HUES[1]

    // 1. External SQLite connection mutates agents row directly:
    //    `total_changes()` on `owner.db` stays UNCHANGED, while `PRAGMA data_version` increments!
    const totalChangesBefore = Number(
      (owner.db.rawDb.prepare('SELECT total_changes() AS c').get() as { c: number }).c,
    );
    const dataVersionBefore = Number(
      (owner.db.rawDb.prepare('PRAGMA data_version').get() as { data_version: number }).data_version,
    );

    const externalConn = new DatabaseSync(owner.db.dbPath);
    try {
      externalConn.exec('PRAGMA busy_timeout = 5000;');
      externalConn
        .prepare("UPDATE agents SET role_defaults_json = ? WHERE id = ?")
        .run(JSON.stringify({ role: 'test', policy: 'review', network: 'off' }), canonicalManagedAgentId(sessA.id));
    } finally {
      externalConn.close();
    }

    const totalChangesAfter = Number(
      (owner.db.rawDb.prepare('SELECT total_changes() AS c').get() as { c: number }).c,
    );
    const dataVersionAfter = Number(
      (owner.db.rawDb.prepare('PRAGMA data_version').get() as { data_version: number }).data_version,
    );
    expect(totalChangesAfter).toBe(totalChangesBefore);
    expect(dataVersionAfter).not.toBe(dataVersionBefore);

    // Cache MUST invalidate immediately with NO restart and fall back truthfully to live JSON (never serving stale 'test'/'review')!
    const statsBeforeExt = coord.getReadStats();
    const afterExtList = coord.projectSessions(sessions);
    expect(afterExtList[0]!.config.role).toBe('edit');
    expect(afterExtList[0]!.config.policy).toBe('workspace');
    expect(afterExtList[0]!.config.tools).toEqual(['git']);
    expect(coord.getReadStats().staleFallbacks).toBeGreaterThan(statsBeforeExt.staleFallbacks);
    expect(coord.projectSession(sessA).config.role).toBe('edit');
    expect(coord.resolveHue(sessA)).toBeUndefined(); // stale row falls back rather than serving drifted SQLite hue

    // 2. Corrupt metadata freshness stamp -> truthful fallback to JSON (`missing_stamp`).
    const execB = deterministicLegacyExecId(sessB.id);
    owner.db.rawDb
      .prepare('UPDATE metadata SET value = ? WHERE key = ?')
      .run('{corrupt-json', `${SHADOW_SESSION_META_PREFIX}${execB}`);
    const corruptCheck = projectManagedSessionFromRegistry(owner.db, sessB);
    expect(corruptCheck.fromRegistry).toBe(false);
    expect(corruptCheck.stale).toBe(true);
    expect(corruptCheck.staleReason).toBe('missing_stamp');
    expect(coord.projectSession(sessB).title).toBe('Watermark Agent B');

    // 3. Deleted metadata freshness stamp -> truthful fallback (`missing_stamp`).
    owner.db.rawDb
      .prepare('DELETE FROM metadata WHERE key = ?')
      .run(`${SHADOW_SESSION_META_PREFIX}${execB}`);
    const missingStampCheck = projectManagedSessionFromRegistry(owner.db, sessB);
    expect(missingStampCheck.fromRegistry).toBe(false);
    expect(missingStampCheck.staleReason).toBe('missing_stamp');

    // 4. Missing SQLite agent row -> truthful fallback (`missing`).
    owner.db.rawDb.prepare('DELETE FROM execution_sessions WHERE agent_id = ?').run(canonicalManagedAgentId(sessB.id));
    owner.db.rawDb.prepare('DELETE FROM agents WHERE id = ?').run(canonicalManagedAgentId(sessB.id));
    const missingRowCheck = projectManagedSessionFromRegistry(owner.db, sessB);
    expect(missingRowCheck.fromRegistry).toBe(false);
    expect(missingRowCheck.staleReason).toBe('missing');
    expect(coord.projectSessions(sessions)[1]!.title).toBe('Watermark Agent B');

    // 5. Closed/unavailable SQLite -> truthful fallback to live JSON with zero throws.
    await owner.close();
    expect(coord.projectSession(sessA).config.role).toBe('edit');
    expect(coord.projectSessions(sessions)).toHaveLength(2);
    expect(coord.resolveHue(sessA)).toBeUndefined();
  });

  it('preserves exact role and network parity for UI configFrom-style Edit agents (policy=workspace, omitted role) and picks up post-startup live team hints on mutation', async () => {
    const dataDir = makeTempDir('lattice-s3a-role-parity-');
    const repoDir = makeTempDir('lattice-s3a-role-parity-repo-');
    const now = new Date().toISOString();

    // Standalone UI-created Edit agent: configFrom omits `role` (and may omit `network`); roleOf derives 'edit' from policy='workspace'.
    const editOmittedRole: ManagedSession = makeFixtureSession({
      id: 'sess-ui-edit-1',
      provider: 'claude',
      title: 'UI Edit Agent',
      cwd: repoDir,
      updatedAt: now,
      config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', trustRuntime: true },
    });
    // Team Edit agent with free-text participant role ('Teammate') and omitted config.role.
    const teamEditFreeText: ManagedSession = makeFixtureSession({
      id: 'sess-ui-edit-team',
      provider: 'claude',
      title: 'Team Edit Agent',
      cwd: repoDir,
      updatedAt: now,
      config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', network: 'off', trustRuntime: true },
    });
    // Team Edit agent with valid AgentRoleKind hint ('coordinate') while config.role is omitted.
    const teamHintCoord: ManagedSession = makeFixtureSession({
      id: 'sess-ui-edit-coord-hint',
      provider: 'claude',
      title: 'Hint Coord Agent',
      cwd: repoDir,
      updatedAt: now,
      config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', network: 'off', trustRuntime: true },
    });
    const sessions: ManagedSession[] = [editOmittedRole, teamEditFreeText, teamHintCoord];
    writeStateJson(dataDir, sessions);

    const liveHints = new Map<string, LegacyTeamParticipantHint>([
      [teamEditFreeText.id, { participantId: 'p-free', teamId: 'team-1', handle: 'teammate-a', role: 'Teammate', color: 1 }],
      [teamHintCoord.id, { participantId: 'p-coord', teamId: 'team-1', handle: 'lead-a', role: 'coordinate', color: 2 }],
    ]);

    const owner = await LatticePersistenceOwner.open(dataDir);
    openOwners.push(owner);
    const coord = new AgentRegistryShadowCoordinator({
      dataDir,
      getPersistence: () => owner,
      getSessions: () => sessions,
      getTeamHints: () => liveHints,
      registryReadEnabled: true,
    });
    coord.runStartupShadowImport({ force: true });

    // 1. SQLite stores 'edit' (NOT 'review') for policy='workspace' with omitted role (standalone and free-text 'Teammate' hint).
    const reg = new AgentRegistry(owner.db);
    expect(reg.getAgent(canonicalManagedAgentId(editOmittedRole.id))?.roleDefaults.role).toBe('edit');
    expect(reg.getAgent(canonicalManagedAgentId(teamEditFreeText.id))?.roleDefaults.role).toBe('edit');
    expect(reg.getAgent(canonicalManagedAgentId(teamHintCoord.id))?.roleDefaults.role).toBe('coordinate');

    // 2. Switch-ON projection hits SQLite AND matches switch-OFF identically (omitted config.role & network stay undefined!).
    const statsBefore = coord.getReadStats();
    const projected = coord.projectSessions(sessions);
    const statsAfter = coord.getReadStats();
    expect(statsAfter.hits - statsBefore.hits).toBe(3);
    expect(statsAfter.staleFallbacks).toBe(statsBefore.staleFallbacks);

    expect(projected[0]!.config.policy).toBe('workspace');
    expect(projected[0]!.config.role).toBeUndefined();
    expect('role' in projected[0]!.config).toBe(false);
    expect('network' in projected[0]!.config).toBe(false);
    expect(projected[0]).toEqual(editOmittedRole);

    expect(projected[1]!.config.policy).toBe('workspace');
    expect(projected[1]!.config.role).toBeUndefined();
    expect(projected[1]).toEqual(teamEditFreeText);

    expect(projected[2]!.config.policy).toBe('workspace');
    expect(projected[2]!.config.role).toBeUndefined();
    expect(projected[2]).toEqual(teamHintCoord);

    // 3. Part A Commit 3 + Must-Hold 2 invariant: onSessionMutation keeps getTeamHints() off the mutation hot path;
    //    if a post-startup team hint arrives later, projectSession() detects the digest difference and falls back truthfully
    //    to live JSON (zero stale data) until compareDrift() refreshes cached hints.
    const postStartupSess: ManagedSession = makeFixtureSession({
      id: 'sess-post-startup-team',
      provider: 'claude',
      title: 'Late Team Member',
      cwd: repoDir,
      updatedAt: now,
      config: { model: 'claude-fixture', policy: 'workspace', access: 'restricted', network: 'off', trustRuntime: true },
    });
    sessions.push(postStartupSess);
    liveHints.set(postStartupSess.id, { participantId: 'p-late', teamId: 'team-2', handle: 'late-builder', role: 'Architect', color: 5 });

    coord.managedHook().onSessionMutation?.({ kind: 'create', session: postStartupSess });
    const projLate = coord.projectSession(postStartupSess);
    expect(projLate.config.role).toBeUndefined();
    expect(projLate).toEqual(postStartupSess);
    expect(reg.getAgent(canonicalManagedAgentId(postStartupSess.id))?.roleDefaults.role).toBe('edit');

    await owner.close();
  });

  it('Section 32/33: serves fresh SQLite projection with staleFallbacks === 0 after non-identity runtime updatedAt bumps (review/context) while still failing closed on rollback, drift, direct SQLite edit, and missing stamp', async () => {
    const dataDir = makeTempDir('lattice-s32-freshness-');
    const repoDir = makeTempDir('lattice-s32-freshness-repo-');
    const cfg = loadConfig({ dataDir, roots: [repoDir], vaultPath: path.join(dataDir, 'missing-vault') });
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true, agentRegistryRead: true },
    });
    ctx.store.state.projects.push({
      id: 'proj-s32',
      name: 'Section 32 Repo',
      slug: 'section-32-repo',
      rootPath: repoDir,
      status: 'active',
      tags: [],
      createdAt: '2026-12-07T17:00:00.000Z',
      updatedAt: '2026-12-07T17:00:00.000Z',
    });

    try {
      await ctx.nativeHosts!.start();
      await ctx.agentRegistryShadow!.whenStartupImportIdle();

      const managed = ctx.agents.managed!;
      const shadow = ctx.agentRegistryShadow!;
      const db = ctx.nativeHosts!.shadowDb!.db;
      expect(shadow.registryReadEnabled).toBe(true);

      // 1. Create session and configure effort='low' at t1 (17:30:05.642Z) -> configVersion=2.
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-07T17:30:00.000Z'));
      const created = managed.create({
        idempotencyKey: 's32-create-low-effort',
        provider: 'claude',
        title: 'Section 32 Effort Agent',
        projectId: 'proj-s32',
        cwd: repoDir,
        config: {
          model: 'claude-fixture',
          effort: 'medium',
          policy: 'workspace',
          access: 'restricted',
          role: 'edit',
          network: 'off',
          approvals: 'scoped',
          trustRuntime: true,
        },
      });

      vi.setSystemTime(new Date('2026-12-07T17:30:05.642Z'));
      const configured = managed.configure(
        created.id,
        created.configVersion,
        {
          ...created.config,
          effort: 'low',
        },
        false,
      );
      expect(configured.config.effort).toBe('low');
      expect(configured.configVersion).toBe(2);
      expect(configured.updatedAt).toBe('2026-12-07T17:30:05.642Z');

      // 2. 11s later (17:30:16.670Z), non-identity runtime mutations (`review()` then `context()`)
      //    advance session.updatedAt while identity/config & sourceDigest stay identical.
      vi.setSystemTime(new Date('2026-12-07T17:30:16.670Z'));
      managed.review(created.id, 'accepted');
      const afterReviewRaw = managed.get(created.id);
      expect(afterReviewRaw.updatedAt).toBe('2026-12-07T17:30:16.670Z');
      expect(afterReviewRaw.config.effort).toBe('low');
      expect(afterReviewRaw.configVersion).toBe(2);

      // Direct projection MUST serve fromRegistry: true (zero false digest_mismatch!).
      const directAfterReview = projectManagedSessionFromRegistry(db, afterReviewRaw);
      expect(directAfterReview.fromRegistry).toBe(true);
      expect(directAfterReview.stale).toBe(false);
      expect(directAfterReview.staleReason).toBeUndefined();
      expect(directAfterReview.session.config.effort).toBe('low');

      // Coordinator list() and get() MUST hit SQLite with staleFallbacks === 0.
      const statsBeforeRead = shadow.getReadStats();
      const listedAfterReview = managed.list().find((s) => s.id === created.id)!;
      expect(listedAfterReview.config.effort).toBe('low');
      expect(listedAfterReview.configVersion).toBe(2);
      const fetchedAfterReview = managed.get(created.id);
      expect(fetchedAfterReview.config.effort).toBe('low');
      const statsAfterReview = shadow.getReadStats();
      expect(statsAfterReview.hits).toBeGreaterThan(statsBeforeRead.hits);
      expect(statsAfterReview.staleFallbacks).toBe(0);

      // Advance again via context() and verify readProjectionCache updates cleanly and serves subsequent reads with zero SQLite table queries.
      vi.setSystemTime(new Date('2026-12-07T17:30:27.000Z'));
      managed.context(created.id, [], 'non-identity runtime context note');
      const listedAfterContext = managed.list().find((s) => s.id === created.id)!;
      expect(listedAfterContext.updatedAt).toBe('2026-12-07T17:30:27.000Z');
      expect(listedAfterContext.config.effort).toBe('low');
      expect(shadow.getReadStats().staleFallbacks).toBe(0);

      const prepareSpy = vi.spyOn(db.rawDb, 'prepare');
      const cachedSecondList = managed.list().find((s) => s.id === created.id)!;
      expect(cachedSecondList.config.effort).toBe('low');
      const tableQueries = prepareSpy.mock.calls.filter(([sql]) =>
        /FROM\s+(?:agents|execution_sessions|metadata)\b/i.test(String(sql)),
      );
      expect(tableQueries.length).toBe(0);
      prepareSpy.mockRestore();

      // 3. Negative guard A: rollback timestamp (`session.updatedAt < storedUpdatedAt`) MUST fail closed to JSON.
      const rolledBack: ManagedSession = {
        ...listedAfterContext,
        updatedAt: '2026-12-07T17:30:01.000Z',
      };
      const rollbackCheck = projectManagedSessionFromRegistry(db, rolledBack);
      expect(rollbackCheck.fromRegistry).toBe(false);
      expect(rollbackCheck.stale).toBe(true);
      expect(rollbackCheck.staleReason).toBe('digest_mismatch');

      // 3b. Unparseable timestamp MUST fail closed to JSON.
      const badTimestamp: ManagedSession = {
        ...listedAfterContext,
        updatedAt: 'not-an-iso-timestamp',
      };
      const badTsCheck = projectManagedSessionFromRegistry(db, badTimestamp);
      expect(badTsCheck.fromRegistry).toBe(false);
      expect(badTsCheck.stale).toBe(true);
      expect(badTsCheck.staleReason).toBe('digest_mismatch');

      // 4. Negative guard B: config/identity drift with forward updatedAt MUST fail closed to JSON (`digest_mismatch`).
      const configDrifted: ManagedSession = {
        ...listedAfterContext,
        updatedAt: '2026-12-07T17:31:00.000Z',
        config: { ...listedAfterContext.config, effort: 'high' },
      };
      const driftCheck = projectManagedSessionFromRegistry(db, configDrifted);
      expect(driftCheck.fromRegistry).toBe(false);
      expect(driftCheck.stale).toBe(true);
      expect(driftCheck.staleReason).toBe('digest_mismatch');
      expect(driftCheck.session.config.effort).toBe('high');

      // 5. Negative guard C: direct SQLite row edit MUST fail closed to JSON (`row_mismatch`).
      const agentId = canonicalManagedAgentId(created.id);
      db.rawDb
        .prepare('UPDATE agents SET role_defaults_json = ? WHERE id = ?')
        .run(JSON.stringify({ role: 'edit', policy: 'workspace', network: 'off', effort: 'high' }), agentId);
      const rowEditCheck = projectManagedSessionFromRegistry(db, listedAfterContext);
      expect(rowEditCheck.fromRegistry).toBe(false);
      expect(rowEditCheck.stale).toBe(true);
      expect(rowEditCheck.staleReason).toBe('row_mismatch');
      expect(rowEditCheck.session.config.effort).toBe('low');

      // 6. Negative guard D: missing freshness stamp MUST fail closed to JSON (`missing_stamp`).
      const execId = deterministicLegacyExecId(created.id);
      db.rawDb.prepare('DELETE FROM metadata WHERE key = ?').run(`${SHADOW_SESSION_META_PREFIX}${execId}`);
      const missingStampCheck = projectManagedSessionFromRegistry(db, listedAfterContext);
      expect(missingStampCheck.fromRegistry).toBe(false);
      expect(missingStampCheck.stale).toBe(true);
      expect(missingStampCheck.staleReason).toBe('missing_stamp');
    } finally {
      vi.useRealTimers();
      ctx.agentRegistryShadow?.stopStartupShadowImport();
      ctx.agentRegistryShadow?.stopDriftSchedule();
      await ctx.rooms.stop();
      await ctx.agents.managed?.shutdown();
      await ctx.nativeHosts?.stop();
    }
  });
});
