import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ManagedSession } from '../../../shared/unified.js';
import { createContext, type AppContext } from '../../app.js';
import { loadConfig } from '../../config.js';
import { readLatticeSchemaMarker } from '../../db/data-schema.js';
import { deterministicLegacyAgentId } from '../../db/shadow-import.js';
import { pageCookieName, readPageKey } from '../../lib/page-key.js';
import { readNativeHostFlags } from '../../native-hosts/flags.js';
import { startServer } from '../../start.js';
import { AgentRegistry } from '../registry.js';
import {
  NATIVE_AGENT_REGISTRY_READ_SWITCH,
  isAgentRegistryReadEnabled,
} from './registry-shadow.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'lattice-track4-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
    projectId: overrides.projectId ?? 'proj-fixture',
    cwd: overrides.cwd ?? path.join(os.tmpdir(), 'fixture-repo'),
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

function seedFixtureDataDir(
  dataDir: string,
  sessions: ManagedSession[],
  teams: Array<{
    id: string;
    key: string;
    name: string;
    participants: Array<{
      id: string;
      handle: string;
      role: string;
      sessionId: string;
      provider: string;
      joinedAt: string;
      color: number;
    }>;
  }> = [],
): { stateFile: string; roomsFile: string; stateBytes: Buffer; roomsBytes: Buffer } {
  const orchDir = path.join(dataDir, 'orchestration');
  const roomsDir = path.join(dataDir, 'rooms');
  fs.mkdirSync(orchDir, { recursive: true });
  fs.mkdirSync(roomsDir, { recursive: true });

  const stateFile = path.join(orchDir, 'state.json');
  const roomsFile = path.join(roomsDir, 'rooms.json');

  fs.writeFileSync(
    stateFile,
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

  fs.writeFileSync(
    roomsFile,
    JSON.stringify(
      {
        schemaVersion: 2,
        rooms: [],
        messages: [],
        deliveries: [],
        nextSeq: {},
        teams,
        tasks: [],
        actions: [],
        activity: [],
        artifacts: [],
      },
      null,
      2,
    ),
    'utf8',
  );

  return {
    stateFile,
    roomsFile,
    stateBytes: fs.readFileSync(stateFile),
    roomsBytes: fs.readFileSync(roomsFile),
  };
}

describe('WP-1 persistent agent shadow import, identity drift, and gated registry reads', () => {
  it('defaults LATTICE_NATIVE_AGENT_REGISTRY_READ to ON in v2 (when shadowDb is on) and OFF in v1/main with reversible opt-outs', () => {
    expect(NATIVE_AGENT_REGISTRY_READ_SWITCH).toBe('LATTICE_NATIVE_AGENT_REGISTRY_READ');
    expect(isAgentRegistryReadEnabled({})).toBe(false);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_HOSTS: 'on' })).toBe(false);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_SHADOW_DB: 'on' })).toBe(false);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'on' })).toBe(true);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_SHADOW_DB: 'off' })).toBe(false);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' })).toBe(false);
    expect(isAgentRegistryReadEnabled({ LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' })).toBe(false);
    expect(isAgentRegistryReadEnabled({ LATTICE_NATIVE_AGENT_REGISTRY_READ: 'on' })).toBe(true);
    expect(isAgentRegistryReadEnabled({ LATTICE_NATIVE_AGENT_REGISTRY_READ: '1' })).toBe(true);
    expect(isAgentRegistryReadEnabled({ LATTICE_NATIVE_AGENT_REGISTRY_READ: 'true' })).toBe(true);
  });

  it('runs idempotent shadow import at v2 start with atomic backups, populates agents & execution_sessions, lists candidate duplicates without auto-merging, and leaves v1 untouched', async () => {
    const repoDir = makeTempDir('lattice-repo-');
    const sessA = '11111111111111111111111111111111';
    const sessB = '22222222222222222222222222222222';
    const sessC = '33333333333333333333333333333333';
    const sessCursor = '44444444444444444444444444444444';

    const fixtures = [
      makeFixtureSession({ id: sessA, provider: 'claude', title: 'Atlas Builder', cwd: repoDir }),
      // Looks like the same agent (same normalized display name & handle on another provider): MUST NOT auto-merge.
      makeFixtureSession({ id: sessB, provider: 'codex', title: '  atlas   builder ', cwd: repoDir }),
      makeFixtureSession({
        id: sessC,
        provider: 'grok',
        title: 'Security Reviewer',
        cwd: repoDir,
        config: { model: 'grok-fixture', policy: 'review', role: 'review', network: 'off', trustRuntime: true },
      }),
      makeFixtureSession({ id: sessCursor, provider: 'cursor', title: 'Historical Cursor', cwd: repoDir }),
    ];

    // 1. v1 default (shadowDb OFF): zero SQLite files, zero backups created.
    const v1Dir = makeTempDir('lattice-v1-off-');
    const v1Seed = seedFixtureDataDir(v1Dir, fixtures);
    const v1Port = await findFreePort();
    let v1Ctx: AppContext | undefined;
    const v1Service = await startServer({
      config: loadConfig({ dataDir: v1Dir, vaultPath: path.join(v1Dir, 'missing-vault'), port: v1Port }),
      seedReal: false,
      discoverVault: false,
      contextFactory: (cfg, opts) => {
        v1Ctx = createContext(cfg, opts);
        return v1Ctx;
      },
    });
    try {
      expect(fs.existsSync(path.join(v1Dir, 'lattice', 'lattice.sqlite'))).toBe(false);
      expect(fs.existsSync(`${v1Seed.stateFile}.pre-sqlite.bak`)).toBe(false);
      expect(v1Ctx?.agentRegistryShadow?.registryReadEnabled).toBe(false);
      expect(v1Ctx?.agentRegistryShadow?.getDriftSummary().shadowImported).toBe(false);
    } finally {
      await v1Service.stop();
    }

    // 2. v2 start (shadowDb ON via v2 flags, read switch still OFF): shadow import runs cleanly.
    const v2Dir = makeTempDir('lattice-v2-shadow-');
    const v2Seed = seedFixtureDataDir(v2Dir, fixtures, [
      {
        id: 'team-1',
        key: 'team-key-1',
        name: 'Fixture Team',
        participants: [
          {
            id: 'part-1',
            handle: 'atlas-builder',
            role: 'edit',
            sessionId: sessA,
            provider: 'claude',
            joinedAt: '2026-12-01T10:00:00.000Z',
            color: 2,
          },
        ],
      },
    ]);
    const v2DefaultFlags = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' });
    expect(v2DefaultFlags.agentRegistryRead).toBe(true);
    const v2Flags = {
      ...v2DefaultFlags,
      processHost: false,
      fsWatch: false,
      terminalHost: false,
      providerV3: false,
      worktreePool: false,
      agentRegistryRead: false,
      shadowDb: true,
    };

    const port1 = await findFreePort();
    let ctx1: AppContext | undefined;
    const svc1 = await startServer({
      config: loadConfig({ dataDir: v2Dir, vaultPath: path.join(v2Dir, 'missing-vault'), port: port1 }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: v2Flags,
      contextFactory: (cfg, opts) => {
        ctx1 = createContext(cfg, opts);
        return ctx1;
      },
    });
    try {
      await ctx1!.agentRegistryShadow!.whenStartupImportIdle();
      // Atomic backup created for state.json before writing; rooms.json is NOT directly parsed by shadow-import when live RoomService provides team hints.
      const stateBytesAfterBoot = fs.readFileSync(v2Seed.stateFile);
      const roomsBytesAfterBoot = fs.readFileSync(v2Seed.roomsFile);
      expect(fs.existsSync(`${v2Seed.stateFile}.pre-sqlite.bak`)).toBe(true);
      expect(fs.readFileSync(`${v2Seed.stateFile}.pre-sqlite.bak`).equals(stateBytesAfterBoot)).toBe(true);
      expect(roomsBytesAfterBoot.equals(v2Seed.roomsBytes)).toBe(true);
      expect(ctx1!.agentRegistryShadow!.getLastImportSummary()?.backupSha256).toBe(
        ctx1!.agentRegistryShadow!.getLastImportSummary()?.sourceSha256,
      );

      // Rollback marker stays shadow-only (`ignoredByOlder: true`).
      const marker = readLatticeSchemaMarker(v2Dir);
      expect(marker?.ignoredByOlder).toBe(true);

      const shadow = ctx1!.agentRegistryShadow!;
      expect(shadow.registryReadEnabled).toBe(false);
      const firstImport = shadow.getLastImportSummary();
      expect(firstImport?.status).toBe('completed');
      expect(firstImport?.importedAgents).toBe(3);
      expect(firstImport?.importedSessions).toBe(3);
      expect(firstImport?.quarantinedCursor).toBe(1);

      // `agents` and `execution_sessions` populated; ZERO automatic merge of duplicate candidates.
      const db = ctx1!.nativeHosts!.shadowDb!.db;
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c).toBe(3);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM execution_sessions').get() as { c: number }).c).toBe(3);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM legacy_cursor_records').get() as { c: number }).c).toBe(1);

      // Candidate duplicate listed in both summary & persisted SQLite import_receipts with autoMerged: false.
      expect(firstImport?.candidateDuplicates).toHaveLength(1);
      expect(firstImport?.candidateDuplicates[0]?.autoMerged).toBe(false);
      expect(firstImport?.candidateDuplicates[0]?.reasons).toEqual(
        expect.arrayContaining(['same_normalized_name', 'same_candidate_handle']),
      );
      expect(firstImport?.candidateDuplicates[0]?.members.map((m) => m.legacySessionId).sort()).toEqual([sessA, sessB]);

      const receiptRow = db.rawDb
        .prepare('SELECT details_json FROM import_receipts WHERE id = ?')
        .get(firstImport!.receiptId) as { details_json: string };
      const receiptDetails = JSON.parse(receiptRow.details_json) as {
        summary: { candidateDuplicateCount: number; candidateDuplicates: Array<{ autoMerged: boolean }> };
      };
      expect(receiptDetails.summary.candidateDuplicateCount).toBe(1);
      expect(receiptDetails.summary.candidateDuplicates[0]?.autoMerged).toBe(false);

      // Initial drift check is clean (equivalent: true).
      const summary = shadow.getDriftSummary();
      expect(summary.checked).toBe(true);
      expect(summary.equivalent).toBe(true);
      expect(summary.shadowImported).toBe(true);
      expect(summary.candidateDuplicateCount).toBe(1);
      expect(summary.driftedCount).toBe(0);
      expect(summary.authoritativeStore).toBe('legacy-json');
    } finally {
      await svc1.stop();
    }

    // 3. Restart on the SAME dataDir: idempotent across restarts with verified_existing backup and identical row counts.
    const port2 = await findFreePort();
    let ctx2: AppContext | undefined;
    const svc2 = await startServer({
      config: loadConfig({ dataDir: v2Dir, vaultPath: path.join(v2Dir, 'missing-vault'), port: port2 }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: v2Flags,
      contextFactory: (cfg, opts) => {
        ctx2 = createContext(cfg, opts);
        return ctx2;
      },
    });
    try {
      await ctx2!.agentRegistryShadow!.whenStartupImportIdle();
      const secondImport = ctx2!.agentRegistryShadow!.getLastImportSummary();
      expect(['completed', 'skipped']).toContain(secondImport?.status);
      // Single-backup rule: valid primary .pre-sqlite.bak is kept without rotating new backups on restart.
      if (secondImport?.stateBackup) {
        expect(['created', 'verified_existing']).toContain(secondImport.stateBackup.status);
      }
      // Re-running shadow import on unchanged state skips immediately with zero extra rows or receipts.
      const thirdImport = ctx2!.agentRegistryShadow!.runStartupShadowImport();
      expect(thirdImport?.status).toBe('skipped');
      expect(thirdImport?.receiptId).toBe(secondImport?.receiptId);
      const db = ctx2!.nativeHosts!.shadowDb!.db;
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c).toBe(3);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM execution_sessions').get() as { c: number }).c).toBe(3);
      expect(ctx2!.agentRegistryShadow!.getDriftSummary().equivalent).toBe(true);
    } finally {
      await svc2.stop();
    }
  }, 30_000);

  it('detects and reports identity drift across name, hue, role, defaults, and missing rows while JSON stays truth', async () => {
    const dataDir = makeTempDir('lattice-drift-');
    const repoDir = makeTempDir('lattice-drift-repo-');
    const sess1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const sess2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    seedFixtureDataDir(dataDir, [
      makeFixtureSession({
        id: sess1,
        provider: 'claude',
        title: 'Primary Builder',
        cwd: repoDir,
        config: {
          model: 'claude-fixture-1',
          effort: 'medium',
          policy: 'workspace',
          access: 'restricted',
          role: 'edit',
          network: 'off',
          approvals: 'scoped',
          trustRuntime: true,
        },
      }),
      makeFixtureSession({
        id: sess2,
        provider: 'codex',
        title: 'Code Reviewer',
        cwd: repoDir,
        config: {
          model: 'codex-fixture-1',
          policy: 'review',
          access: 'restricted',
          role: 'review',
          network: 'off',
          approvals: 'scoped',
          trustRuntime: true,
        },
      }),
    ]);

    const port = await findFreePort();
    let ctx: AppContext | undefined;
    const svc = await startServer({
      config: loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { shadowDb: true },
      contextFactory: (cfg, opts) => {
        ctx = createContext(cfg, opts);
        return ctx;
      },
    });

    try {
      await ctx!.agentRegistryShadow!.whenStartupImportIdle();
      const shadow = ctx!.agentRegistryShadow!;
      const managed = ctx!.agents.managed!;
      expect(shadow.getDriftSummary().equivalent).toBe(true);

      // 1. Real ManagedSessions.rename() and configure() sync incrementally into SQLite (zero drift).
      await managed.rename(sess1, 'Renamed Builder');
      expect(managed.get(sess1).title).toBe('Renamed Builder');
      expect(shadow.compareDrift()!.equivalent).toBe(true);

      const s2Before = managed.get(sess2);
      managed.configure(
        sess2,
        s2Before.version,
        {
          model: 'codex-fixture-2',
          effort: 'high',
          policy: 'review',
          access: 'restricted',
          role: 'coordinate',
          network: 'off',
          approvals: 'scoped',
          trustRuntime: true,
        },
        true,
      );
      expect(shadow.compareDrift()!.equivalent).toBe(true);

      // 2. External SQLite divergence across name, hue, role, and defaults is detected by compareDrift().
      const db = ctx!.nativeHosts!.shadowDb!.db;
      const registry = new AgentRegistry(db);
      const agent1Id = deterministicLegacyAgentId(sess1);
      const currentAgent1 = registry.getAgent(agent1Id)!;
      registry.updateAgent(agent1Id, {
        displayName: 'Stale SQLite Builder',
        hue: (currentAgent1.hue + 45) % 360,
      });
      const agent2Id = deterministicLegacyAgentId(sess2);
      registry.updateAgent(agent2Id, {
        roleDefaults: {
          role: 'review',
          policy: 'review',
          access: 'restricted',
          network: 'off',
          approvals: 'scoped',
          model: 'codex-fixture-1',
        },
      });
      const afterDivergence = shadow.compareDrift()!;
      expect(afterDivergence.equivalent).toBe(false);
      expect(afterDivergence.driftedByField).toEqual({ name: 1, hue: 1, role: 1, defaults: 1 });
      expect(afterDivergence.items.find((i) => i.legacySessionId === sess1)?.driftedFields).toEqual(
        expect.arrayContaining(['name', 'hue']),
      );
      expect(afterDivergence.items.find((i) => i.legacySessionId === sess2)?.driftedFields).toEqual(
        expect.arrayContaining(['role', 'defaults']),
      );

      // 3. New session created via ManagedSessions.create() syncs incrementally; deleting its SQLite row reports missingInSqlite.
      const created = managed.create({
        idempotencyKey: 'track4-create-new-session-key',
        provider: 'claude',
        title: 'Freshly Created Agent',
        workRoot: repoDir,
        config: {
          model: 'claude-fixture-1',
          policy: 'review',
          access: 'restricted',
          role: 'review',
          network: 'off',
          trustRuntime: true,
        },
      });
      const createdAgentId = deterministicLegacyAgentId(created.id);
      expect(registry.getAgent(createdAgentId)?.displayName).toBe('Freshly Created Agent');
      db.rawDb.prepare('DELETE FROM execution_sessions WHERE agent_id = ?').run(createdAgentId);
      db.rawDb.prepare('DELETE FROM agents WHERE id = ?').run(createdAgentId);

      shadow.compareDrift();
      const summary = shadow.getDriftSummary();
      expect(summary.checked).toBe(true);
      expect(summary.equivalent).toBe(false);
      expect(summary.missingInSqlite).toBe(1);
      expect(summary.driftedCount).toBe(2);
      expect(summary.driftedByField).toEqual({ name: 1, hue: 1, role: 1, defaults: 1 });
      expect(summary.authoritativeStore).toBe('legacy-json');

      // 4. Verify managedHook() contract matches @track1-c1 spec cleanly.
      const hook = shadow.managedHook();
      expect(typeof hook.onSessionMutation).toBe('function');
      expect(typeof hook.projectReadSession).toBe('function');
      expect(hook.projectReadSession!(managed.get(sess1)).title).toBe('Renamed Builder');
    } finally {
      await svc.stop();
    }
  }, 30_000);

  it('serves JSON truth when LATTICE_NATIVE_AGENT_REGISTRY_READ is OFF and reads SQLite AgentRegistry when ON across HTTP routes and AgentService', async () => {
    const dataDir = makeTempDir('lattice-reg-read-');
    const repoDir = makeTempDir('lattice-reg-read-repo-');
    const sessId = 'cccccccccccccccccccccccccccccccc';

    const { stateFile } = seedFixtureDataDir(dataDir, [
      makeFixtureSession({
        id: sessId,
        provider: 'claude',
        title: 'JSON Truth Title',
        cwd: repoDir,
        config: {
          model: 'json-truth-model',
          effort: 'low',
          policy: 'workspace',
          access: 'restricted',
          role: 'edit',
          network: 'off',
          approvals: 'scoped',
          trustRuntime: true,
        },
      }),
    ]);

    const runCheck = async (registryRead: boolean, divergeSqlite: boolean) => {
      const port = await findFreePort();
      let ctx: AppContext | undefined;
      const svc = await startServer({
        config: loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port }),
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { shadowDb: true },
        agentRegistryRead: registryRead,
        contextFactory: (cfg, opts) => {
          ctx = createContext(cfg, opts);
          return ctx;
        },
      });
      try {
        await ctx!.agentRegistryShadow!.whenStartupImportIdle();
        const db = ctx!.nativeHosts!.shadowDb!.db;
        const registry = new AgentRegistry(db);
        const agentId = deterministicLegacyAgentId(sessId);
        const expectedFreshHue = registry.getAgent(agentId)!.hue;
        if (divergeSqlite) {
          // Artificially diverge SQLite row AFTER startup shadow import while keeping state.json at JSON truth.
          registry.updateAgent(agentId, {
            displayName: 'SQLite Registry Title',
            hue: 288,
            roleDefaults: {
              role: 'coordinate',
              policy: 'review',
              access: 'restricted',
              network: 'off',
              approvals: 'ask',
              model: 'sqlite-registry-model',
              effort: 'high',
            },
          });
        }

        const key = readPageKey(dataDir);
        const headers = { cookie: `${pageCookieName(port)}=${key}` };

        const statusRes = await fetch(`${svc.url}/api/managed/status`, { headers });
        expect(statusRes.status).toBe(200);
        const statusJson = (await statusRes.json()) as { sessions: ManagedSession[] };
        const statusSess = statusJson.sessions.find((s) => s.id === sessId)!;

        const snapRes = await fetch(`${svc.url}/api/managed/sessions/${sessId}`, { headers });
        expect(snapRes.status).toBe(200);
        const snapJson = (await snapRes.json()) as { session: ManagedSession };

        const overviewRes = await fetch(`${svc.url}/api/native-hosts/overview`, { headers });
        expect(overviewRes.status).toBe(200);
        const overviewJson = (await overviewRes.json()) as {
          teammates: Array<{ id: string; title: string; hue?: number }>;
        };
        const overviewMate = overviewJson.teammates.find((t) => t.id === sessId)!;

        const listed = await ctx!.agents.list();
        const listedAgent = listed.agents.find((a) => a.managedId === sessId)!;
        const fetchedAgent = await ctx!.agents.get('claude', sessId);

        return {
          statusSess,
          snapSess: snapJson.session,
          overviewMate,
          expectedFreshHue,
          listedAgent,
          fetchedAgent,
          liveJsonTitle: ctx!.agents.managed!.get(sessId).title,
          readStats: ctx!.agentRegistryShadow!.getReadStats(),
          stateOnDisk: JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
            managed: { sessions: ManagedSession[] };
          },
        };
      } finally {
        await svc.stop();
      }
    };

    // 1. Switch OFF (default): every surface reads JSON truth; zero registry reads.
    const offResult = await runCheck(false, false);
    expect(offResult.statusSess.title).toBe('JSON Truth Title');
    expect(offResult.statusSess.config.role).toBe('edit');
    expect(offResult.statusSess.config.model).toBe('json-truth-model');
    expect(offResult.snapSess.title).toBe('JSON Truth Title');
    expect(offResult.overviewMate.title).toBe('JSON Truth Title');
    expect(offResult.overviewMate.hue).toBeUndefined();
    expect(offResult.listedAgent.title).toBe('JSON Truth Title');
    expect(offResult.fetchedAgent.title).toBe('JSON Truth Title');
    expect(offResult.readStats).toEqual({ registryReadEnabled: false, hits: 0, fallbacks: 0, staleFallbacks: 0 });

    // 2. Switch ON with fresh SQLite row: reads identity, defaults & hue from SQLite AgentRegistry with zero stale fallbacks.
    const onFreshResult = await runCheck(true, false);
    expect(onFreshResult.statusSess.title).toBe('JSON Truth Title');
    expect(onFreshResult.statusSess.config.role).toBe('edit');
    expect(onFreshResult.statusSess.config.policy).toBe('workspace');
    expect(onFreshResult.statusSess.config.model).toBe('json-truth-model');
    expect(onFreshResult.statusSess.config.effort).toBe('low');
    expect(onFreshResult.snapSess.title).toBe('JSON Truth Title');
    expect(onFreshResult.overviewMate.title).toBe('JSON Truth Title');
    expect(onFreshResult.overviewMate.hue).toBe(onFreshResult.expectedFreshHue);
    expect(onFreshResult.listedAgent.title).toBe('JSON Truth Title');
    expect(onFreshResult.fetchedAgent.title).toBe('JSON Truth Title');
    expect(onFreshResult.readStats.registryReadEnabled).toBe(true);
    expect(onFreshResult.readStats.hits).toBeGreaterThanOrEqual(4);
    expect(onFreshResult.readStats.staleFallbacks).toBe(0);
    expect(onFreshResult.liveJsonTitle).toBe('JSON Truth Title');
    expect(onFreshResult.stateOnDisk.managed.sessions.find((s) => s.id === sessId)?.title).toBe('JSON Truth Title');

    // 3. Switch ON with stale/diverged SQLite row: falls back safely to authoritative live JSON and increments staleFallbacks.
    const onStaleResult = await runCheck(true, true);
    expect(onStaleResult.statusSess.title).toBe('JSON Truth Title');
    expect(onStaleResult.statusSess.config.policy).toBe('workspace');
    expect(onStaleResult.statusSess.config.model).toBe('json-truth-model');
    expect(onStaleResult.overviewMate.hue).toBeUndefined();
    expect(onStaleResult.readStats.staleFallbacks).toBeGreaterThanOrEqual(4);
  }, 30_000);
});
