import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, createContext, type AppContext } from '../../app.js';
import { loadConfig } from '../../config.js';
import { LatticeDb } from '../../db/lattice-db.js';
import { deterministicLegacyExecId, SHADOW_SESSION_META_PREFIX } from '../../db/shadow-import.js';
import { pageCookie } from '../../lib/page-key.js';
import { OrchestrationStore } from '../../orchestration/store.js';
import { createProductionScopedWorkerProvisioner } from '../../orchestration/v2/live-bridges.js';
import { canonicalManagedAgentId } from '../agent-id.js';
import { AgentRegistry } from '../registry.js';
import {
  exportSqliteAgentsToJson,
  exportSqliteAgentsToLegacyStateJson,
  importAgentsExportIntoSqlite,
  readAgentsExportDocumentFromDb,
  verifyAgentsExportRoundTrip,
  verifyLegacyExportParity,
  WITHDRAWN_SESSION_META_PREFIX,
  type LegacyStateExportDocument,
  type WithdrawnSessionTombstone,
} from '../registry-export.js';
import {
  loadOrchestrationStateFromSqlite,
  saveOrchestrationStateToSqlite,
} from './sqlite-store.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const EXPORT_AGENTS_CLI = path.join(REPO_ROOT, 'scripts', 'export-agents-json.mjs');

const tempDirs: string[] = [];
const activeStops: Array<() => Promise<void> | void> = [];

function makeFixture(opts: {
  readonly dataDir?: string;
  readonly projDir?: string;
  readonly shadowDb?: boolean;
  readonly roomsSqlite?: boolean;
  readonly agentsSqlite?: boolean;
} = {}) {
  const root = opts.dataDir ? path.dirname(opts.dataDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'la02-withdraw-'));
  if (!opts.dataDir) tempDirs.push(root);
  const dataDir = opts.dataDir ?? path.join(root, 'data');
  const projDir = opts.projDir ?? path.join(root, 'project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  const port = 49481;
  const cfg = loadConfig({ dataDir, port, roots: [projDir] });
  const ctx: AppContext = createContext(cfg, {
    seedReal: false,
    discoverVault: false,
    activityBackground: false,
    nativeHostFlags: {
      shadowDb: opts.shadowDb ?? true,
      roomsSqlite: opts.roomsSqlite ?? true,
      agentsSqlite: opts.agentsSqlite ?? true,
    },
  });
  if (!ctx.store.state.projects.some((p) => p.id === 'synthetic')) {
    ctx.store.state.projects.push({
      id: 'synthetic',
      name: 'Fixture',
      kind: 'code',
      description: '',
      rootPath: projDir,
      tags: [],
      archived: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }
  const managed = ctx.agents.managed!;
  const createSession = (
    provider: 'claude' | 'codex',
    extra: {
      readonly idempotencyKey?: string;
      readonly title?: string;
      readonly agentId?: string;
      readonly parentSessionId?: string;
    } = {},
  ) =>
    managed.create({
      provider,
      projectId: 'synthetic',
      idempotencyKey: extra.idempotencyKey ?? randomUUID(),
      ...(extra.title ? { title: extra.title } : {}),
      ...(extra.agentId ? { agentId: extra.agentId } : {}),
      ...(extra.parentSessionId ? { parentSessionId: extra.parentSessionId } : {}),
      config: { model: 'fixture', policy: 'review', trustRuntime: true } as any,
    });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await ctx.rooms.stop();
    ctx.orchestration.stop();
    await ctx.tokenSessions?.stop();
    await ctx.nativeHosts?.stop();
  };
  activeStops.push(stop);
  return { root, dataDir, projDir, port, ctx, managed, createSession, stop };
}

afterEach(async () => {
  while (activeStops.length) {
    const fn = activeStops.pop()!;
    try { await fn(); } catch { /* ignore */ }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('LA-02: Withdrawn managed session lifecycle and export integrity', () => {
  it.each([6, 7])('keeps a live same-key recreation despite an older writer leaving the withdrawal marker on floor %i', async (floor) => {
    const { dataDir, createSession, managed, stop } = makeFixture();
    const key = randomUUID();
    const kept = createSession('claude');
    const original = createSession('codex', { idempotencyKey: key });
    expect(managed.withdraw(original.id, new Set())).toBe(true);
    const marker = WITHDRAWN_SESSION_META_PREFIX + original.id;
    const db = LatticeDb.open(dataDir);
    const tomb = db.rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(marker) as { value: string };
    db.close();
    const live = createSession('codex', { idempotencyKey: key });
    expect(live.id).toBe(original.id);
    await stop();
    const seeded = LatticeDb.open(dataDir);
    try {
      if (floor === 7) seeded.applyOptionalMigration(7, { feature: 'revision_annotation_provenance' });
      // The trial writes the live session but knows nothing about the new marker.
      seeded.rawDb.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run(marker, tomb.value);
      const auth = loadOrchestrationStateFromSqlite(seeded);
      const doc = readAgentsExportDocumentFromDb(seeded);
      const clean = exportSqliteAgentsToJson(dataDir, { db: seeded, outputPath: path.join(dataDir, 'diagnostic.json') }).legacyState;
      expect(clean.managed.sessions).toEqual(auth.managed.sessions);
      const missing = structuredClone(clean);
      missing.managed.sessions = missing.managed.sessions.filter(s => s.id !== live.id);
      expect(verifyLegacyExportParity(doc, auth, missing, true).join(' ')).toContain('missing authoritative managed session');
    } finally { seeded.close(); }
    const cli = path.join(dataDir, 'cli-live.json');
    execFileSync(process.execPath, [EXPORT_AGENTS_CLI, '--data-dir', dataDir, '--out', cli], { cwd: REPO_ROOT, stdio: 'pipe' });
    const sessions = (JSON.parse(fs.readFileSync(cli, 'utf8')) as LegacyStateExportDocument).managed.sessions;
    expect(sessions.map(s => s.id)).toEqual([kept.id, live.id]);
    expect(sessions[1]?.config).toEqual(live.config);
    expect(exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true }).verifiedOnDisk).toBe(true);
    const store = new OrchestrationStore(dataDir);
    expect(store.readOnly).toBe(false);
    expect(store.state.managed.sessions.map(s => s.id)).toEqual([kept.id, live.id]);
  });

  it.each(['reserved', 'warm'])('refuses withdrawal with %s custody before the first turn', async (kind) => {
    const { managed, createSession, dataDir, projDir, stop } = makeFixture();
    const session = createSession('codex');
    if (kind === 'warm') managed.custody.reserveWarm(session, randomUUID(), randomUUID());
    else managed.custody.reserve(session, randomUUID(), randomUUID());
    expect(() => managed.withdraw(session.id, new Set())).toThrow(/may still be running/);
    expect(managed.get(session.id).id).toBe(session.id);
    await stop();
    const again = makeFixture({ dataDir, projDir });
    expect(again.managed.custody.recoveryAvailable()).toBe(true);
    expect(again.managed.get(session.id).id).toBe(session.id);
  });

  it.each([6, 7])('preserves unmatched history at boot and refuses active custody removal atomically on floor %i', async (floor) => {
    const { createSession, dataDir, projDir, stop } = makeFixture();
    const keep = createSession('claude'), prior = createSession('codex');
    await stop();
    const id = deterministicLegacyExecId(prior.id), shadow = SHADOW_SESSION_META_PREFIX + id;
    const db = LatticeDb.open(dataDir);
    try {
      if (floor === 7) db.applyOptionalMigration(7, { feature: 'revision_annotation_provenance' });
      const registry = new AgentRegistry(db);
      registry.transitionSession(id, { state: 'starting', custodyState: 'reserved' });
      registry.transitionSession(id, { state: 'running', custodyState: 'owned' });
      registry.transitionSession(id, { state: 'running', custodyState: 'uncertain' });
      const next = loadOrchestrationStateFromSqlite(db);
      next.managed.sessions = next.managed.sessions.filter(s => s.id !== prior.id);
      expect(() => saveOrchestrationStateToSqlite(db, next)).toThrow(/unresolved/);
      expect(loadOrchestrationStateFromSqlite(db).managed.sessions).toHaveLength(2);
      // Emulate the trial's older projection, which removed membership but retained shadow history.
      db.rawDb.prepare('UPDATE metadata SET value = ? WHERE key = ?').run(JSON.stringify(next), 'agents_store:orchestration_state');
    } finally { db.close(); }
    const boot = makeFixture({ dataDir, projDir });
    boot.ctx.orchestration.store.mutate(s => { s.bootCount++; });
    await boot.stop();
    const after = LatticeDb.open(dataDir, { readOnly: true });
    try {
      expect(loadOrchestrationStateFromSqlite(after).managed.sessions.map(s => s.id)).toEqual([keep.id]);
      expect(after.rawDb.prepare('SELECT custody_state FROM execution_sessions WHERE id = ?').get(id)).toMatchObject({ custody_state: 'uncertain' });
      expect(after.rawDb.prepare('SELECT key FROM metadata WHERE key = ?').get(shadow)).toBeTruthy();
      expect(after.rawDb.prepare('SELECT key FROM metadata WHERE key = ?').get(WITHDRAWN_SESSION_META_PREFIX + prior.id)).toBeUndefined();
    } finally { after.close(); }
  });

  it('ordinary withdrawal omits withdrawn session across SQLite restart, diagnostic export, and live rollback export with writable legacy state', async () => {
    for (const rollback of [false, true]) {
      const { dataDir, createSession, managed, stop } = makeFixture();
      const idle = createSession('codex', { title: 'Unused Codex' });
      const kept = createSession('claude', { title: 'Kept Claude' });

      expect(managed.withdraw(idle.id, new Set())).toBe(true);
      await stop();

      // SQLite state after withdrawal: tombstone recorded, shadow_session removed, execution_session deleted, canonical agent tombstoned.
      const db = LatticeDb.open(dataDir, { readOnly: true });
      try {
        const fresh = loadOrchestrationStateFromSqlite(db);
        expect(fresh.managed.sessions.map((s) => s.id)).toEqual([kept.id]);

        const tombstoneRow = db.rawDb
          .prepare('SELECT value FROM metadata WHERE key = ?')
          .get(`${WITHDRAWN_SESSION_META_PREFIX}${idle.id}`) as { value?: string } | undefined;
        expect(tombstoneRow?.value).toBeTruthy();
        const tombstone = JSON.parse(tombstoneRow!.value!) as WithdrawnSessionTombstone;
        expect(tombstone.legacySessionId).toBe(idle.id);
        expect(tombstone.executionSessionId).toBe(deterministicLegacyExecId(idle.id));
        expect(tombstone.agentId).toBe(canonicalManagedAgentId(idle.id));

        const shadowLeft = db.rawDb
          .prepare('SELECT 1 FROM metadata WHERE key = ?')
          .get(`${SHADOW_SESSION_META_PREFIX}${deterministicLegacyExecId(idle.id)}`);
        expect(shadowLeft).toBeUndefined();

        const execLeft = db.rawDb
          .prepare('SELECT 1 FROM execution_sessions WHERE id = ?')
          .get(deterministicLegacyExecId(idle.id));
        expect(execLeft).toBeUndefined();

        const agentRow = db.rawDb
          .prepare('SELECT status, tombstoned_at FROM agents WHERE id = ?')
          .get(canonicalManagedAgentId(idle.id)) as { status: string; tombstoned_at: string | null } | undefined;
        expect(agentRow?.status).toBe('tombstoned');
        expect(agentRow?.tombstoned_at).toBeTruthy();
      } finally {
        db.close();
      }

      // Hot SQLite restart shows only 1 session.
      const before = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(before.state.managed.sessions.map((s) => s.id)).toEqual([kept.id]);

      // Diagnostic or live rollback export MUST contain only `kept` and NEVER resurrect `idle`.
      const exported = exportSqliteAgentsToLegacyStateJson(
        dataDir,
        rollback ? { liveRollback: true } : { outputPath: path.join(dataDir, 'diagnostic-copy.json') },
      );
      expect(exported.verifiedOnDisk).toBe(true);
      expect(exported.legacyState.managed.sessions.map((s) => s.id)).toEqual([kept.id]);
      expect(exported.legacyState.managed.sessions.some((s) => s.id === idle.id)).toBe(false);

      const after = new OrchestrationStore(dataDir);
      expect(after.readOnly).toBe(!rollback);
      if (rollback) {
        expect(after.state.managed.sessions.map((s) => s.id)).toEqual([kept.id]);
        expect(after.state.managed.sessions.some((s) => s.id === idle.id)).toBe(false);
        // Writable legacy store after rollback succeeds cleanly.
        after.mutate((st) => { st.bootCount += 1; });
        expect(after.state.bootCount).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('failed scoped-worker provisioning compensation withdraws session cleanly and never resurrects it on rollback export', async () => {
    const { dataDir, projDir, ctx, createSession, stop } = makeFixture();
    const kept = createSession('claude', { title: 'Coordinator' });

    const discarded: Array<{ path: string; branch: string }> = [];
    const fakeWorktreePath = path.join(projDir, 'fake-wt-comp');
    fs.mkdirSync(fakeWorktreePath, { recursive: true });
    let createdProvisionedId: string | undefined;

    const provision = createProductionScopedWorkerProvisioner({
      getManaged: () => ({
        create: (input) => {
          const s = ctx.agents.managed!.create(input);
          createdProvisionedId = s.id;
          return s;
        },
        withdraw: (id, teamMembers) => ctx.agents.managed!.withdraw(id, teamMembers),
        sessionForKey: (k) => ctx.agents.managed!.list().find((s) => s.key === k),
        availableProviders: () => ['codex', 'claude'],
        cliDefaults: () => ({ model: 'fixture' }),
      } as any),
      getWorktrees: () => ({
        ensure: async () => ({ path: fakeWorktreePath, branch: 'agent/compensated' }),
        discard: async (wt: { path: string; branch: string }) => { discarded.push(wt); },
      } as any),
      getProjects: () => ctx.store.state.projects,
      // Force post-create failure right after managed.create() succeeds so compensation runs!
      getDb: () => {
        throw new Error('synthetic post-create registration failure');
      },
    });

    await expect(
      provision({
        idempotencyKey: randomUUID(),
        projectId: 'synthetic',
        provider: 'codex',
        label: 'Failed Worker',
        role: 'edit',
        policy: 'workspace',
        isolateWorktree: true,
      }),
    ).rejects.toThrow(/synthetic post-create registration failure/);

    expect(createdProvisionedId).toBeTruthy();
    expect(discarded).toHaveLength(1);
    expect(ctx.agents.managed!.list().map((s) => s.id)).toEqual([kept.id]);

    await stop();

    const exported = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
    expect(exported.verifiedOnDisk).toBe(true);
    expect(exported.legacyState.managed.sessions.map((s) => s.id)).toEqual([kept.id]);
    expect(exported.legacyState.managed.sessions.some((s) => s.id === createdProvisionedId)).toBe(false);
  });

  it('primary vs sibling withdrawal keeps shared parent agent active while any sibling survives, and tombstones once all sessions are withdrawn', async () => {
    // Subcase A: withdraw sibling while primary survives -> shared agent stays active.
    {
      const { dataDir, createSession, managed, stop } = makeFixture();
      const primary = createSession('claude', { title: 'Shared Primary' });
      const sharedAgentId = canonicalManagedAgentId(primary.id);
      const sibling = createSession('claude', {
        title: 'Shared Sibling',
        agentId: sharedAgentId,
        parentSessionId: primary.id,
      });

      expect(managed.withdraw(sibling.id, new Set())).toBe(true);
      await stop();

      const db = LatticeDb.open(dataDir, { readOnly: true });
      try {
        const agentRow = db.rawDb.prepare('SELECT status, tombstoned_at FROM agents WHERE id = ?').get(sharedAgentId) as { status: string; tombstoned_at: string | null };
        expect(agentRow.status).toBe('active');
        expect(agentRow.tombstoned_at).toBeNull();
      } finally {
        db.close();
      }

      const exported = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
      expect(exported.legacyState.managed.sessions.map((s) => s.id)).toEqual([primary.id]);
    }

    // Subcase B: withdraw primary while sibling survives -> shared agent stays active; then withdraw sibling -> agent tombstoned, 0 sessions exported.
    {
      const { dataDir, createSession, managed, stop } = makeFixture();
      const primary = createSession('claude', { title: 'Primary First' });
      const sharedAgentId = canonicalManagedAgentId(primary.id);
      const sibling = createSession('claude', {
        title: 'Surviving Sibling',
        agentId: sharedAgentId,
        parentSessionId: primary.id,
      });

      expect(managed.withdraw(primary.id, new Set())).toBe(true);

      const dbMid = LatticeDb.open(dataDir, { readOnly: true });
      try {
        const agentRow = dbMid.rawDb.prepare('SELECT status FROM agents WHERE id = ?').get(sharedAgentId) as { status: string };
        expect(agentRow.status).toBe('active');
      } finally {
        dbMid.close();
      }

      const diagMid = exportSqliteAgentsToJson(dataDir, { outputPath: path.join(dataDir, 'mid-diag.json') });
      expect(diagMid.legacyState.managed.sessions.map((s) => s.id)).toEqual([sibling.id]);

      // Now withdraw the surviving sibling as well -> shared canonical agent is tombstoned and neither session exports.
      expect(managed.withdraw(sibling.id, new Set())).toBe(true);
      await stop();

      const dbEnd = LatticeDb.open(dataDir, { readOnly: true });
      try {
        const agentRow = dbEnd.rawDb.prepare('SELECT status, tombstoned_at FROM agents WHERE id = ?').get(sharedAgentId) as { status: string; tombstoned_at: string | null };
        expect(agentRow.status).toBe('tombstoned');
        expect(agentRow.tombstoned_at).toBeTruthy();
      } finally {
        dbEnd.close();
      }

      const exported = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
      expect(exported.legacyState.managed.sessions).toHaveLength(0);
    }
  });

  it('distinguishes archived vs withdrawn sessions, preserves legitimate registry-only identities, and handles same-key retry after withdrawal', async () => {
    const { dataDir, projDir, createSession, managed, stop } = makeFixture();
    const archived = createSession('claude', { title: 'Archived Session' });
    const retryKey = randomUUID();
    const retried = createSession('codex', { idempotencyKey: retryKey, title: 'Retried Session' });
    const withdrawn = createSession('codex', { title: 'Permanently Withdrawn' });

    // Archive one session.
    managed.archive(archived.id);
    // Withdraw two sessions, then re-create one with the same idempotencyKey (same-key retry).
    expect(managed.withdraw(withdrawn.id, new Set())).toBe(true);
    expect(managed.withdraw(retried.id, new Set())).toBe(true);
    const recreated = createSession('codex', { idempotencyKey: retryKey, title: 'Retried Session' });
    expect(recreated.id).toBe(retried.id);

    // Stop live context before adding a legitimate standalone registry-only agent directly to SQLite.
    await stop();

    let registryOnlyId = '';
    const db = LatticeDb.open(dataDir);
    try {
      const registry = new AgentRegistry(db);
      const regAgent = registry.createAgent({
        handle: 'registry-only-specialist',
        displayName: 'Registry Only Specialist',
        hue: 190,
        persona: 'Persistent registry identity with no managed session.',
        roleDefaults: { role: 'review', policy: 'review' },
        trustTier: 'standard',
        preferredProvider: 'claude',
      });
      registryOnlyId = regAgent.id;

      // Verify retried session's tombstone was cleared and its agent is active with tombstoned_at = NULL.
      const staleTomb = db.rawDb.prepare('SELECT 1 FROM metadata WHERE key = ?').get(`${WITHDRAWN_SESSION_META_PREFIX}${retried.id}`);
      expect(staleTomb).toBeUndefined();
      const retriedAgent = db.rawDb.prepare('SELECT status, tombstoned_at FROM agents WHERE id = ?').get(canonicalManagedAgentId(retried.id)) as { status: string; tombstoned_at: string | null };
      expect(retriedAgent.status).toBe('active');
      expect(retriedAgent.tombstoned_at).toBeNull();

      // Verify archived agent status is 'archived', not 'tombstoned'.
      const archivedAgent = db.rawDb.prepare('SELECT status, archived_at FROM agents WHERE id = ?').get(canonicalManagedAgentId(archived.id)) as { status: string; archived_at: string | null };
      expect(archivedAgent.status).toBe('archived');
      expect(archivedAgent.archived_at).toBeTruthy();

      // Verify standalone registry-only agent stays untouched across a subsequent saveOrchestrationStateToSqlite.
      const currentState = loadOrchestrationStateFromSqlite(db);
      saveOrchestrationStateToSqlite(db, currentState);
      expect(registry.getAgent(registryOnlyId)?.status).toBe('active');
    } finally {
      db.close();
    }

    const exported = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
    expect(exported.verifiedOnDisk).toBe(true);
    const exportedIds = exported.legacyState.managed.sessions.map((s) => s.id);
    expect(exportedIds).toContain(archived.id);
    expect(exportedIds).toContain(retried.id);
    // Preserve native identities without creating unauthorized executable sessions.
    expect(exported.legacyState.latticeAgentsExport.agents.map(a => a.id)).toContain(registryOnlyId);
    expect(exportedIds).not.toContain(registryOnlyId);
    expect(exportedIds).not.toContain(withdrawn.id);
    expect(exported.legacyState.managed.sessions.find((s) => s.id === archived.id)?.archivedAt).toBeTruthy();

    // Re-import lossless export into a fresh SQLite DB and verify strict round-trip parity.
    const verifyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'la02-reimport-'));
    tempDirs.push(verifyRoot);
    const verifyDb = LatticeDb.open(path.join(verifyRoot, 'data'));
    const sourceDb = LatticeDb.open(dataDir, { readOnly: true });
    try {
      importAgentsExportIntoSqlite(verifyDb, exported.legacyState);
      const rt = verifyAgentsExportRoundTrip(sourceDb, exported.outputPath, verifyDb);
      expect(rt.lossless).toBe(true);
      expect(rt.legacySchemaValid).toBe(true);
      expect(rt.differences).toEqual([]);
    } finally {
      sourceDb.close();
      verifyDb.close();
    }

    // Re-cutover from exported legacy state back into SQLite preserves surviving sessions (including archived) and does not resurrect withdrawn.
    const recut = makeFixture({ dataDir, projDir, shadowDb: true, agentsSqlite: true, roomsSqlite: true });
    try {
      const allIds = recut.ctx.orchestration.store.state.managed.sessions.map((s) => s.id);
      expect(allIds).toContain(archived.id);
      expect(allIds).toContain(retried.id);
      expect(allIds).not.toContain(registryOnlyId);
      expect(allIds).not.toContain(withdrawn.id);
      expect(recut.ctx.orchestration.store.state.managed.sessions.find((s) => s.id === archived.id)?.archivedAt).toBeTruthy();
    } finally {
      await recut.stop();
    }
  });

  it.each(['held', 'uncertain', 'allocation'])('does not mark an idle projection released over an unresolved %s reference', async kind => {
    const { dataDir, createSession, stop } = makeFixture();
    const session = createSession('codex');
    await stop();
    const db = LatticeDb.open(dataDir);
    try {
      const execId = deterministicLegacyExecId(session.id), now = new Date().toISOString();
      if (kind === 'allocation') {
        db.rawDb.prepare(`
          INSERT INTO compute_allocations (id, requested_by_session_id, driver_id, owner_approval_id, ttl_seconds,
            budget_cap_usd, state, ambient_credentials_mounted, created_at, expires_at, updated_at)
          VALUES ('fixture', ?, 'stand-in', 'fixture', 1, 0, 'cleanup_uncertain', 0, ?, ?, ?)
        `).run(execId, now, now, now);
      } else {
        db.rawDb.prepare(`
          INSERT INTO dispatches (id, agent_id, execution_session_id, operation_id, attempt, result_state,
            execution_state, resource_state, created_at, updated_at)
          VALUES ('fixture', ?, ?, 'fixture', 1, 'pending', ?, ?, ?, ?)
        `).run(canonicalManagedAgentId(session.id), execId, kind === 'held' ? 'execution_ended' : 'uncertain',
          kind === 'held' ? 'held' : 'resources_released', now, now);
      }
      const next = loadOrchestrationStateFromSqlite(db);
      next.managed.sessions = [];
      expect(() => saveOrchestrationStateToSqlite(db, next)).toThrow(/unresolved/);
      expect(loadOrchestrationStateFromSqlite(db).managed.sessions.map(s => s.id)).toEqual([session.id]);
      expect(db.rawDb.prepare('SELECT custody_state FROM execution_sessions WHERE id = ?').get(execId)).toMatchObject({ custody_state: 'idle' });
      expect(db.rawDb.prepare('SELECT key FROM metadata WHERE key = ?').get(WITHDRAWN_SESSION_META_PREFIX + session.id)).toBeUndefined();
    } finally { db.close(); }
  });

  it('preserves FK-referenced execution_sessions row as stopped/released on withdrawal while omitting it from export and keeping lossless round-trip', async () => {
    const { dataDir, createSession, stop } = makeFixture();
    const kept = createSession('claude', { title: 'Kept' });
    const withDispatch = createSession('codex', { title: 'Has Historical Dispatch' });
    const execId = deterministicLegacyExecId(withDispatch.id);
    const agentId = canonicalManagedAgentId(withDispatch.id);

    // Insert a historical dispatch row referencing `execId` in SQLite.
    await stop();
    const dbSeed = LatticeDb.open(dataDir);
    try {
      const nowIso = new Date().toISOString();
      dbSeed.transaction((raw) => {
        raw.prepare(`
          INSERT INTO dispatches (
            id, agent_id, execution_session_id, operation_id, attempt,
            result_state, execution_state, resource_state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 1, 'succeeded', 'execution_ended', 'resources_released', ?, ?)
        `).run('dsp_hist_1', agentId, execId, 'op_hist_1', nowIso, nowIso);
      });
      // Save orchestration state with `withDispatch` removed (simulating withdrawal with historical FK).
      const state = loadOrchestrationStateFromSqlite(dbSeed);
      state.managed.sessions = state.managed.sessions.filter((s) => s.id !== withDispatch.id);
      saveOrchestrationStateToSqlite(dbSeed, state);

      const execRow = dbSeed.rawDb
        .prepare('SELECT state, custody_state, ended_at FROM execution_sessions WHERE id = ?')
        .get(execId) as { state: string; custody_state: string; ended_at: string | null } | undefined;
      expect(execRow?.state).toBe('stopped');
      expect(execRow?.custody_state).toBe('released');
      expect(execRow?.ended_at).toBeTruthy();

      const agentRow = dbSeed.rawDb
        .prepare('SELECT status, tombstoned_at FROM agents WHERE id = ?')
        .get(agentId) as { status: string; tombstoned_at: string | null };
      expect(agentRow.status).toBe('tombstoned');
      expect(agentRow.tombstoned_at).toBeTruthy();
    } finally {
      dbSeed.close();
    }

    // Also verify standalone CLI diagnostic export omits the FK-referenced withdrawn session identically.
    const cliFkDiagOut = path.join(dataDir, 'cli-fk-diag.json');
    execFileSync(process.execPath, [EXPORT_AGENTS_CLI, '--data-dir', dataDir, '--out', cliFkDiagOut], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
      timeout: 30_000,
    });
    const cliFkDoc = JSON.parse(fs.readFileSync(cliFkDiagOut, 'utf8')) as LegacyStateExportDocument;
    expect(cliFkDoc.managed.sessions.map((s) => s.id)).toEqual([kept.id]);
    expect(cliFkDoc.managed.sessions.some((s) => s.id === withDispatch.id)).toBe(false);

    const exported = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
    expect(exported.verifiedOnDisk).toBe(true);
    expect(exported.legacyState.managed.sessions.map((s) => s.id)).toEqual([kept.id]);
    expect(exported.legacyState.managed.sessions.some((s) => s.id === withDispatch.id)).toBe(false);

    // Verify lossless round-trip still passes cleanly even with FK-preserved withdrawn execution_session row!
    const verifyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'la02-fk-rt-'));
    tempDirs.push(verifyRoot);
    const verifyDb = LatticeDb.open(path.join(verifyRoot, 'data'));
    const srcDb = LatticeDb.open(dataDir, { readOnly: true });
    try {
      importAgentsExportIntoSqlite(verifyDb, exported.legacyState);
      const rt = verifyAgentsExportRoundTrip(srcDb, exported.outputPath, verifyDb);
      expect(rt.lossless).toBe(true);
      expect(rt.legacySchemaValid).toBe(true);
      expect(rt.differences).toEqual([]);
    } finally {
      srcDb.close();
      verifyDb.close();
    }
  });

  it('bidirectional parity rejects unexpected extra sessions, withdrawn sessions, and missing sessions while keeping fence intact across interrupted & repeated exports', async () => {
    const { dataDir, createSession, managed, stop } = makeFixture();
    const idle = createSession('codex', { title: 'Withdrawn Extra' });
    const kept = createSession('claude', { title: 'Kept Session' });
    expect(managed.withdraw(idle.id, new Set())).toBe(true);
    await stop();

    const statePath = path.join(dataDir, 'orchestration', 'state.json');
    const fencedBefore = fs.readFileSync(statePath, 'utf8');

    // Direct unit check on verifyLegacyExportParity:
    const db = LatticeDb.open(dataDir, { readOnly: true });
    try {
      const doc = readAgentsExportDocumentFromDb(db);
      const authState = loadOrchestrationStateFromSqlite(db);
      const cleanExport = exportSqliteAgentsToJson(dataDir, {
        db,
        outputPath: path.join(dataDir, 'diag-clean.json'),
      }).legacyState;

      // Clean export passes bidirectional parity with 0 diffs.
      expect(verifyLegacyExportParity(doc, authState, cleanExport, true)).toEqual([]);

      // 1. Unexpected extra session rejected!
      const withExtra = structuredClone(cleanExport);
      withExtra.managed.sessions.push({
        ...structuredClone(withExtra.managed.sessions[0]!),
        id: 'unexpected_phantom_session_999',
        key: 'managed:codex:unexpected_phantom_session_999',
      });
      const extraDiffs = verifyLegacyExportParity(doc, authState, withExtra, true);
      expect(extraDiffs.some((d) => d.includes('unexpected_phantom_session_999') && d.includes('unexpected extra session'))).toBe(true);

      // 2. Withdrawn session injected rejected!
      const withWithdrawn = structuredClone(cleanExport);
      withWithdrawn.managed.sessions.push({
        ...structuredClone(withWithdrawn.managed.sessions[0]!),
        id: idle.id,
        key: `managed:codex:${idle.id}`,
      });
      const withdrawnDiffs = verifyLegacyExportParity(doc, authState, withWithdrawn, true);
      expect(withdrawnDiffs.some((d) => d.includes(idle.id) && d.includes('withdrawn session'))).toBe(true);

      // 3. Missing required session rejected!
      const withMissing = structuredClone(cleanExport);
      withMissing.managed.sessions = [];
      const missingDiffs = verifyLegacyExportParity(doc, authState, withMissing, true);
      expect(missingDiffs.some((d) => d.includes(kept.id) && d.includes('missing'))).toBe(true);
    } finally {
      db.close();
    }

    // End-to-end interrupted/tampered rollback export keeps fence and SQLite authority intact!
    expect(() =>
      exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true,
        onAfterTargetWrite: (target) => {
          const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as LegacyStateExportDocument;
          parsed.managed.sessions.push({
            ...structuredClone(parsed.managed.sessions[0]!),
            id: idle.id,
            key: `managed:codex:${idle.id}`,
          });
          fs.writeFileSync(target, JSON.stringify(parsed, null, 2), 'utf8');
        },
      }),
    ).toThrow(/EXPORT_VERIFICATION_FAILED|failed SHA-256|failed post-write parity/);

    // Fence MUST be restored verbatim and legacy store MUST remain read-only.
    expect(fs.readFileSync(statePath, 'utf8')).toBe(fencedBefore);
    const fencedCheck = new OrchestrationStore(dataDir);
    expect(fencedCheck.readOnly).toBe(true);

    // Repeated clean export attempt succeeds after interrupted export!
    const retryExport = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
    expect(retryExport.verifiedOnDisk).toBe(true);
    expect(retryExport.authorityCleared).toBe(true);
    expect(retryExport.legacyState.managed.sessions.map((s) => s.id)).toEqual([kept.id]);
  });

  it('reactivates a tombstoned parent identity when a live secondary replaces its withdrawn primary', async () => {
    const { dataDir, createSession, managed, stop } = makeFixture();
    const primary = createSession('claude', { title: 'P1' });
    const agentId = canonicalManagedAgentId(primary.id);
    expect(managed.withdraw(primary.id, new Set())).toBe(true);
    const secondary = createSession('claude', {
      title: 'P2',
      agentId,
      parentSessionId: primary.id,
    });
    await stop();

    const db = LatticeDb.open(dataDir, { readOnly: true });
    try {
      const identity = db.rawDb.prepare('SELECT status, tombstoned_at FROM agents WHERE id = ?').get(agentId) as { status: string; tombstoned_at: string | null };
      expect(identity).toEqual({ status: 'active', tombstoned_at: null });
    } finally {
      db.close();
    }
    const exported = exportSqliteAgentsToJson(dataDir, { outputPath: path.join(dataDir, 'p2.json') });
    expect(exported.document.sessions.map(s => s.id)).toContain(deterministicLegacyExecId(secondary.id));
    expect(exported.legacyState.managed.sessions.map(s => s.id)).toEqual([secondary.id]);
  });

  it('rebinds persisted providers when a withdrawn same-key conversation is recreated by another provider', async () => {
    const { dataDir, createSession, managed, stop } = makeFixture();
    const key = 'same-key-a1';
    const original = createSession('codex', { idempotencyKey: key, title: 'Original' });
    const execId = deterministicLegacyExecId(original.id);
    const db = LatticeDb.open(dataDir);
    try {
      const now = new Date().toISOString();
      db.rawDb.prepare(`
        INSERT INTO dispatches (id, agent_id, execution_session_id, operation_id, attempt, result_state,
          execution_state, resource_state, created_at, updated_at)
        VALUES ('same-key-clean', ?, ?, 'same-key-clean', 1, 'cancelled', 'execution_ended', 'resources_released', ?, ?)
      `).run(canonicalManagedAgentId(original.id), execId, now, now);
    } finally {
      db.close();
    }
    expect(managed.withdraw(original.id, new Set())).toBe(true);
    const recreated = createSession('claude', { idempotencyKey: key, title: 'Replacement' });
    expect(recreated.id).toBe(original.id);
    await stop();

    const after = LatticeDb.open(dataDir, { readOnly: true });
    try {
      expect(after.rawDb.prepare("SELECT json_extract(value, '$.displayName') AS name FROM metadata WHERE key=?")
        .get('exec_snapshot:' + execId)).toEqual({ name: 'Replacement' });
      expect(after.rawDb.prepare("SELECT json_extract(value, '$.displayName') AS name FROM metadata WHERE key LIKE ?")
        .all('exec_snapshot_history:' + execId + ':%')).toEqual([{ name: 'Original' }]);
      expect(after.rawDb.prepare('SELECT provider FROM execution_sessions WHERE id = ?').get(execId)).toEqual({ provider: 'claude' });
      expect(after.rawDb.prepare('SELECT preferred_provider FROM agents WHERE id = ?').get(canonicalManagedAgentId(original.id))).toEqual({ preferred_provider: 'claude' });
    } finally {
      after.close();
    }

    const diagnostic = exportSqliteAgentsToJson(dataDir, { outputPath: path.join(dataDir, 'same-key.json') });
    expect(diagnostic.document.sessions.find(s => s.id === execId)?.provider).toBe('claude');
    const cli = path.join(dataDir, 'same-key-cli.json');
    execFileSync(process.execPath, [EXPORT_AGENTS_CLI, '--data-dir', dataDir, '--out', cli], { cwd: REPO_ROOT, stdio: 'pipe' });
    expect((JSON.parse(fs.readFileSync(cli, 'utf8')) as LegacyStateExportDocument).latticeAgentsExport.sessions.find(s => s.id === execId)?.provider).toBe('claude');
  });

  it('does not resurrect a secondary shadow row when authoritative membership omits it', async () => {
    const { dataDir, createSession, stop } = makeFixture();
    const primary = createSession('claude', { title: 'P1' });
    const secondary = createSession('claude', {
      title: 'P2',
      agentId: canonicalManagedAgentId(primary.id),
      parentSessionId: primary.id,
    });
    await stop();
    const db = LatticeDb.open(dataDir);
    try {
      const authoritative = loadOrchestrationStateFromSqlite(db);
      authoritative.managed.sessions = authoritative.managed.sessions.filter(s => s.id !== secondary.id);
      db.rawDb.prepare('UPDATE metadata SET value = ? WHERE key = ?').run(JSON.stringify(authoritative), 'agents_store:orchestration_state');
      const exported = exportSqliteAgentsToJson(dataDir, { db, outputPath: path.join(dataDir, 'orphan-secondary.json') });
      expect(exported.legacyState.managed.sessions.map(s => s.id)).toEqual([primary.id]);
      expect(verifyLegacyExportParity(readAgentsExportDocumentFromDb(db), authoritative, exported.legacyState, true)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('does not retire an auxiliary execution row while a sibling still owns the parent identity', async () => {
    const { dataDir, createSession, managed, stop } = makeFixture();
    const primary = createSession('claude', { title: 'P1' });
    const agentId = canonicalManagedAgentId(primary.id);
    const sibling = createSession('claude', { title: 'P2', agentId, parentSessionId: primary.id });
    const db = LatticeDb.open(dataDir);
    try {
      const now = new Date().toISOString();
      db.rawDb.prepare(`
        INSERT INTO execution_sessions (id, agent_id, project_id, host_id, worktree_id, cwd, provider,
          provider_session_id, mode, access, fencing_epoch, custody_state, state, budget_cap_usd,
          agent_config_version, conversation_id, thread_id, context_scope_hash, created_at, updated_at, ended_at)
        VALUES ('exec_live_sibling_aux', ?, NULL, 'host_local', NULL, 'C:/synthetic', 'claude', NULL,
          'history_import', 'read', 0, 'idle', 'idle', NULL, 1, NULL, NULL, '${'a'.repeat(64)}', ?, ?, NULL)
      `).run(agentId, now, now);
    } finally { db.close(); }

    expect(managed.withdraw(primary.id, new Set())).toBe(true);
    await stop();
    const after = LatticeDb.open(dataDir, { readOnly: true });
    try {
      expect(after.rawDb.prepare('SELECT id FROM execution_sessions WHERE id = ?').get('exec_live_sibling_aux')).toEqual({ id: 'exec_live_sibling_aux' });
      expect(after.rawDb.prepare('SELECT status, tombstoned_at FROM agents WHERE id = ?').get(agentId)).toEqual({ status: 'active', tombstoned_at: null });
    } finally { after.close(); }
    const exported = exportSqliteAgentsToJson(dataDir, { outputPath: path.join(dataDir, 'sibling-auxiliary.json') });
    expect(exported.legacyState.managed.sessions.map(s => s.id)).toEqual([sibling.id]);
  });

  it('CLI export, mounted HTTP export in refused-rollback mode, and combined v7 fixture preserve unrelated operational records and omit withdrawn sessions', async () => {
    // Part A: combined v7 legacy fixture -> cut over with both stores active -> withdraw 1 -> mounted HTTP export in refused-rollback mode.
    const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'la02-v7-http-'));
    tempDirs.push(rootA);
    const dataDirA = path.join(rootA, 'data');
    const projDirA = path.join(rootA, 'project');

    const legacy = makeFixture({ dataDir: dataDirA, projDir: projDirA, shadowDb: false, roomsSqlite: false, agentsSqlite: false });
    const sKeep = legacy.createSession('claude', { title: 'V7 Kept' });
    const sDrop = legacy.createSession('codex', { title: 'V7 Dropped' });
    legacy.ctx.orchestration.store.mutate((st) => {
      st.roles.push({ projectId: 'synthetic', role: 'Lead', agentKey: sKeep.key, updatedAt: new Date().toISOString() });
      st.attentionMarks['mark-v7'] = { state: 'acknowledged', at: new Date().toISOString() } as any;
    });
    await legacy.stop();

    // Cut over with both SQLite authorities enabled and withdraw sDrop.
    const cutover = makeFixture({ dataDir: dataDirA, projDir: projDirA, shadowDb: true, roomsSqlite: true, agentsSqlite: true });
    expect(cutover.managed.withdraw(sDrop.id, new Set())).toBe(true);
    await cutover.stop();

    // Boot in refused-rollback mode (agentsSqlite: false) and trigger mounted POST /api/managed/export-sqlite.
    const rollbackHost = makeFixture({ dataDir: dataDirA, projDir: projDirA, shadowDb: false, roomsSqlite: false, agentsSqlite: false });
    try {
      expect(rollbackHost.ctx.orchestration.store.readOnly).toBe(true);
      const app = createApp(rollbackHost.ctx);
      const origin = `http://127.0.0.1:${rollbackHost.port}`;
      const headers = {
        host: `127.0.0.1:${rollbackHost.port}`,
        origin,
        cookie: pageCookie(rollbackHost.port, rollbackHost.ctx.page.key).split(';')[0]!,
        'x-agentic-os-approval': rollbackHost.ctx.orchestration.approvalToken,
      };
      const missing = await app.request(`${origin}/api/managed/export-sqlite`, { method: 'POST', headers });
      expect(missing.status).toBe(409);
      expect(rollbackHost.ctx.orchestration.store.readOnly).toBe(true);
      const res = await app.request(`${origin}/api/managed/export-sqlite`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ liveRollback: true }),
      });
      expect(res.status).toBe(200);
      expect(rollbackHost.ctx.orchestration.store.readOnly).toBe(false);
      expect(rollbackHost.ctx.orchestration.store.state.managed.sessions.map((s) => s.id)).toEqual([sKeep.id]);
      expect(rollbackHost.ctx.orchestration.store.state.roles).toHaveLength(1);
      expect(rollbackHost.ctx.orchestration.store.state.attentionMarks['mark-v7']).toBeTruthy();
    } finally {
      await rollbackHost.stop();
    }

    // Part B: CLI export (`node scripts/export-agents-json.mjs`) on a fresh withdrawn fixture.
    const { dataDir: dataDirB, createSession: createB, managed: managedB, stop: stopB } = makeFixture();
    const keepB = createB('claude', { title: 'CLI Keep' });
    const dropB = createB('codex', { title: 'CLI Drop' });
    expect(managedB.withdraw(dropB.id, new Set())).toBe(true);
    await stopB();

    const cliDiagOut = path.join(dataDirB, 'cli-diag.json');
    execFileSync(process.execPath, [EXPORT_AGENTS_CLI, '--data-dir', dataDirB, '--out', cliDiagOut], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
      timeout: 30_000,
    });
    const cliDiagDoc = JSON.parse(fs.readFileSync(cliDiagOut, 'utf8')) as LegacyStateExportDocument;
    expect(cliDiagDoc.managed.sessions.map((s) => s.id)).toEqual([keepB.id]);

    execFileSync(process.execPath, [EXPORT_AGENTS_CLI, '--data-dir', dataDirB, '--live-rollback'], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
      timeout: 30_000,
    });
    const cliRollbackStore = new OrchestrationStore(dataDirB);
    expect(cliRollbackStore.readOnly).toBe(false);
    expect(cliRollbackStore.state.managed.sessions.map((s) => s.id)).toEqual([keepB.id]);
  });
});
