import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readSchemaStates, rollbackCompat } from '../../scripts/build-identity.mjs';
import { createApp, createContext } from '../app.js';
import { loadConfig } from '../config.js';
import {
  LATTICE_AUTHORITY_MIN_READER,
  LATTICE_SCHEMA_VERSION,
  agentsCutoverTransitionPath,
  optionalMigrationTransitionPath,
  readAgentsAuthorityMarker,
  readLatticeSchemaMarker,
  writeLatticeSchemaMarker,
  writeOptionalMigrationTransition,
} from '../db/data-schema.js';
import { LatticeDb, LatticeDbError } from '../db/lattice-db.js';
import { MIGRATION_007_WP5_ANNOTATION_PROVENANCE } from '../db/migrations/007-wp5-annotation-provenance.js';
import { migrationChecksum } from '../db/migrations/index.js';
import { LatticePersistenceOwner } from '../db/persistence-owner.js';
import { gitExecutable } from '../lib/git-safety.js';
import { pageCookie } from '../lib/page-key.js';
import { readNativeHostFlags } from '../native-hosts/flags.js';
import { ORCH_SCHEMA, OrchestrationStore } from '../orchestration/store.js';
import { AgentRegistry, AgentRegistryError } from './registry.js';
import {
  AGENTS_SQLITE_FEATURE,
  checkAgentsCutoverCompatibility,
  executeAgentsSqliteCutover,
  formatOlderBuildCutoverRefusalMessage,
  readAgentsCutoverTransition,
  recoverInterruptedAgentsCutover,
  writeAgentsCutoverTransition,
} from './registry-cutover.js';
import {
  ensureAgentsSqliteCutover,
  loadOrchestrationStateFromSqlite,
  saveOrchestrationStateToSqlite,
} from './managed/sqlite-store.js';
import {
  exportSqliteAgentsToJson,
  exportSqliteAgentsToLegacyStateJson,
  importAgentsExportIntoSqlite,
  verifyAgentsExportRoundTrip,
  type LegacyStateExportDocument,
} from './registry-export.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];

function makeTempDir(prefix = 'lattice-s3b-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const git = gitExecutable();
  if (!git) throw new Error('git executable not found on PATH');
  return execFileSync(git, args, {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(): string {
  const repoDir = makeTempDir('lattice-s3b-git-');
  runGit(repoDir, ['init', '-b', 'main']);
  runGit(repoDir, ['config', 'user.email', 'fixture@example.invalid']);
  runGit(repoDir, ['config', 'user.name', 'Fixture User']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Fixture Repo\n', 'utf8');
  runGit(repoDir, ['add', 'README.md']);
  runGit(repoDir, ['commit', '-m', 'initial commit']);
  return repoDir;
}

function seedLegacyDataFiles(dataDir: string): { stateFile: string; custodyFile: string; roomsFile: string } {
  const orchDir = path.join(dataDir, 'orchestration');
  const roomsDir = path.join(dataDir, 'rooms');
  fs.mkdirSync(orchDir, { recursive: true });
  fs.mkdirSync(roomsDir, { recursive: true });

  const stateFile = path.join(orchDir, 'state.json');
  const custodyFile = path.join(orchDir, 'custody.json');
  const roomsFile = path.join(roomsDir, 'rooms.json');

  fs.writeFileSync(
    stateFile,
    JSON.stringify(
      {
        schemaVersion: 7,
        bootCount: 2,
        managed: {
          version: 1,
          nextSeq: 1,
          sessions: [],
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
        updatedAt: '2026-12-06T00:00:00.000Z',
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(custodyFile, JSON.stringify({ version: 1, records: [] }, null, 2), 'utf8');
  fs.writeFileSync(
    roomsFile,
    JSON.stringify(
      {
        schemaVersion: 2,
        rooms: [],
        messages: [],
        deliveries: [],
        nextSeq: {},
        teams: [],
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
  return { stateFile, custodyFile, roomsFile };
}

afterEach(() => {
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

describe('Stage 3B preparation: lossless JSON export, cutover snapshot + older-build refusal, and dual-worktree proof', () => {
  it('exports all agents, sessions, hosts, metadata snapshots, and quarantined Cursor records to readable JSON with lossless round-trip verification (programmatic + CLI)', () => {
    const sourceDir = makeTempDir('lattice-s3b-export-src-');
    const verifyDir = makeTempDir('lattice-s3b-export-dst-');
    const db = LatticeDb.open(sourceDir);
    openDbs.push(db);
    const registry = new AgentRegistry(db);

    const a1 = registry.createAgent({
      handle: 'alpha-builder',
      displayName: 'Alpha Builder',
      hue: 177,
      persona: 'Builds persistent agent systems carefully.',
      roleDefaults: {
        role: 'edit',
        policy: 'workspace',
        access: 'restricted',
        network: 'ask',
        approvals: 'scoped',
        domains: ['docs.example.com'],
        tools: ['git', 'node'],
        grants: ['skills', 'issues'],
        mcp: ['context7'],
        mcpRead: ['vault-read'],
        model: 'claude-sonnet-fixture',
        effort: 'high',
      },
      trustTier: 'trusted',
      preferredProvider: 'claude',
      preferredAccountId: 'acct_primary',
      preferredHostId: 'host_local',
    });

    const a2 = registry.createAgent({
      handle: 'beta-reviewer',
      displayName: 'Beta Reviewer',
      hue: 241,
      persona: 'Reviews code diffs.',
      roleDefaults: { role: 'review', policy: 'review', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'codex',
    });
    registry.pauseAgent(a2.id);

    const a3 = registry.createAgent({
      handle: 'gamma-archived',
      displayName: 'Gamma Archived',
      hue: 342,
      persona: 'Archived specialist.',
      roleDefaults: { role: 'test', policy: 'review', network: 'off' },
      trustTier: 'restricted',
      preferredProvider: 'grok',
    });
    registry.archiveAgent(a3.id);

    const a4 = registry.createAgent({
      handle: 'delta-tombstoned',
      displayName: 'Delta Tombstoned',
      hue: 68,
      persona: 'Tombstoned after session.',
      roleDefaults: { role: 'coordinate', policy: 'review', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'local',
    });

    const s1 = registry.createSession({
      agentId: a1.id,
      projectId: 'proj_export_1',
      hostId: 'host_local',
      worktreeId: 'wt_export_a',
      cwd: 'C:\\Worktrees\\export\\wt-a',
      provider: 'claude',
      providerSessionId: 'prov-sess-a1',
      access: 'write',
      fencingEpoch: 1,
      custodyState: 'owned',
      state: 'running',
      budgetCapUsd: 12.5,
      vaultTrust: {
        vaultRoot: 'C:\\Vaults\\fixture',
        projectId: 'proj_export_1',
        mode: 'direct_write_shadow',
        allowedNotesOrPaths: ['03 - Projects/Agentic OS.md'],
      },
      conversation: {
        conversationId: 'conv_export_a',
        threadId: 'thread_a',
        cursorSeq: 9,
        stoppedThroughSeq: 7,
        unseenFromSeq: 9,
        projectedMessageCount: 9,
      },
    });

    const s2 = registry.createSession({
      agentId: a4.id,
      projectId: 'proj_export_1',
      hostId: 'host_local',
      cwd: 'C:\\Worktrees\\export\\wt-d',
      provider: 'local',
      access: 'read',
      fencingEpoch: 1,
      custodyState: 'owned',
      state: 'running',
    });
    registry.releaseCustody(s2.id, {
      sessionId: s2.id,
      fencingEpoch: 1,
      source: 'verified_exit',
      verifiedBy: 'fixture-verifier',
      confirmedAt: '2026-12-06T01:00:00.000Z',
      evidence: 'exit=0',
    });
    const delResult = registry.deleteAgent(a4.id);
    expect(delResult.mode).toBe('tombstoned');

    // Insert a quarantined Cursor record and custom metadata to verify both export & round-trip cleanly.
    db.transaction((raw) => {
      raw
        .prepare(
          `INSERT INTO legacy_cursor_records(id, source_session_id, provider_label, title, cwd, payload_json, quarantined_at)
           VALUES ('cursor_export_1', 'legacy-cursor-1', 'Cursor (removed)', 'Old Cursor', 'C:\\Legacy', '{"legacySessionId":"legacy-cursor-1"}', '2026-12-06T00:00:00.000Z')`,
        )
        .run();
      raw
        .prepare('INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('custom_export_meta:note', JSON.stringify({ preserved: true, tag: 's3b-roundtrip' }));
    });

    // Seed an existing legacy orchestration/state.json with non-agent state to verify preservation & pre-overwrite backup.
    const existingStatePath = path.join(sourceDir, 'orchestration', 'state.json');
    fs.mkdirSync(path.dirname(existingStatePath), { recursive: true });
    const preExistingState = {
      schemaVersion: 7,
      bootCount: 4,
      managed: { version: 1, nextSeq: 1, sessions: [], actions: [], events: [], requests: [] },
      dispatches: [],
      roles: [{ projectId: 'proj_export_1', role: 'Lead', agentKey: 'managed:claude:lead', updatedAt: '2026-12-06T00:00:00.000Z' }],
      attentionMarks: { 'mark-1': { state: 'acknowledged', at: '2026-12-06T00:00:00.000Z' } },
      usage: {},
      associations: [],
      links: [],
      relationsRev: 3,
      updatedAt: '2026-12-06T00:00:00.000Z',
    };
    const originalStateText = `${JSON.stringify(preExistingState, null, 2)}\n`;
    fs.writeFileSync(existingStatePath, originalStateText, 'utf8');

    // 1. Cut over SQLite to authoritative, then run guarded programmatic export back to ACTUAL legacy state.json format with pre-overwrite backup.
    const fixedNow = () => new Date('2026-12-06T02:00:00.000Z');
    const cutover = executeAgentsSqliteCutover(sourceDir, { db, now: () => new Date('2026-12-06T01:59:00.000Z') });
    expect(fs.readFileSync(path.join(cutover.snapshotDir, 'orchestration', 'state.json'), 'utf8')).toBe(originalStateText);
    const fencedStateText = fs.readFileSync(existingStatePath, 'utf8');
    const exported = exportSqliteAgentsToLegacyStateJson(sourceDir, { liveRollback: true, db, now: fixedNow, allowRegistryOnlyConversion: true });
    expect(exported.outputPath).toBe(existingStatePath);
    expect(exported.agentsCount).toBe(4);
    expect(exported.sessionsCount).toBe(2);
    expect(exported.aliasesCount).toBe(4);
    expect(exported.metadataCount).toBeGreaterThanOrEqual(4);
    expect(exported.legacyCursorRecordsCount).toBe(1);
    // 2 sessions (s1 for a1, s2 for a4) + 2 session-less non-tombstoned agents (a2, a3) = 4 legacy ManagedSessions.
    expect(exported.legacySessionsCount).toBe(4);
    expect(exported.verifiedOnDisk).toBe(true);
    expect(exported.authorityCleared).toBe(true);
    expect(exported.backupPath).toBeTruthy();
    expect(fs.existsSync(exported.backupPath!)).toBe(true);
    expect(fs.readFileSync(exported.backupPath!, 'utf8')).toBe(fencedStateText);

    const parsedLegacy = JSON.parse(fs.readFileSync(existingStatePath, 'utf8')) as LegacyStateExportDocument;
    expect(parsedLegacy.schemaVersion).toBe(ORCH_SCHEMA);
    expect(parsedLegacy.bootCount).toBe(4);
    expect(parsedLegacy.relationsRev).toBe(3);
    expect(parsedLegacy.roles).toHaveLength(1);
    expect(parsedLegacy.attentionMarks['mark-1']?.state).toBe('acknowledged');
    expect(parsedLegacy.managed.version).toBe(1);
    expect(parsedLegacy.managed.nextSeq).toBe(1);
    expect(parsedLegacy.managed.sessions).toHaveLength(4);
    expect(parsedLegacy.managed.sessions.find((s) => s.id === s1.id)?.cwd).toBe('C:\\Worktrees\\export\\wt-a');
    expect(parsedLegacy.managed.sessions.find((s) => s.id === s1.id)?.binding.nativeId).toBe('prov-sess-a1');
    expect(parsedLegacy.managed.sessions.find((s) => s.id === s1.id)?.config.domains).toEqual(['docs.example.com']);
    expect(parsedLegacy.managed.sessions.find((s) => s.id === a2.id)?.title).toBe('Beta Reviewer');
    expect(parsedLegacy.managed.sessions.find((s) => s.id === a3.id)?.archivedAt).toBeTruthy();

    const parsedDoc = parsedLegacy.latticeAgentsExport;
    expect(parsedDoc.format).toBe('lattice-agents-export');
    expect(parsedDoc.version).toBe(2);
    expect(parsedDoc.agents.find((a) => a.id === a1.id)?.roleDefaults.domains).toEqual(['docs.example.com']);
    expect(parsedDoc.sessions.find((s) => s.id === s1.id)?.budgetCapUsd).toBe(12.5);
    expect(parsedDoc.sessions.find((s) => s.id === s1.id)?.identitySnapshot?.personaHash).toBeTruthy();
    expect(parsedDoc.sessions.find((s) => s.id === s2.id)?.custodyRelease?.source).toBe('verified_exit');
    expect(parsedDoc.aliases.find((al) => al.agentId === a1.id)?.handle).toBe('alpha-builder');
    expect(parsedDoc.metadata.some((m) => m.key === 'custom_export_meta:note')).toBe(true);

    // 1b. Older build (OrchestrationStore at schema 7) loads the exported state.json cleanly with readOnly === false!
    const olderBuildStore = new OrchestrationStore(sourceDir);
    expect(olderBuildStore.readOnly).toBe(false);
    expect(olderBuildStore.state.schemaVersion).toBe(ORCH_SCHEMA);
    expect(olderBuildStore.state.managed.sessions).toHaveLength(4);
    expect(olderBuildStore.state.managed.sessions.find((s) => s.id === s1.id)?.title).toBe('Alpha Builder');

    // 2. Round-trip rehearsal into a brand-new SQLite DB proving ZERO fields lost (hosts, agents, sessions, aliases, metadata, cursor).
    const verifyDb = LatticeDb.open(verifyDir);
    openDbs.push(verifyDb);
    const reimported = importAgentsExportIntoSqlite(verifyDb, parsedLegacy);
    expect(reimported.importedAgents).toBe(4);
    expect(reimported.importedSessions).toBe(2);
    expect(reimported.importedAliases).toBe(4);
    expect(reimported.importedMetadata).toBeGreaterThanOrEqual(4);
    expect(reimported.importedLegacyCursorRecords).toBe(1);

    const verification = verifyAgentsExportRoundTrip(db, existingStatePath, verifyDb);
    expect(verification.legacySchemaValid).toBe(true);
    expect(verification.lossless).toBe(true);
    expect(verification.differences).toEqual([]);

    // 3. CLI script (`scripts/export-agents-json.mjs`) writes ACTUAL legacy state.json with pre-overwrite backup & identical data.
    db.close();
    const cliDir = makeTempDir('lattice-s3b-cli-out-');
    const cliOutPath = path.join(cliDir, 'diagnostic.json');
    fs.mkdirSync(path.dirname(cliOutPath), { recursive: true });
    fs.writeFileSync(cliOutPath, '{"sentinel":"prior-cli-file"}\n', 'utf8');
    const repoRoot = path.resolve(import.meta.dirname, '..', '..');
    const cliScript = path.join(repoRoot, 'scripts', 'export-agents-json.mjs');
    const cliStdout = execFileSync(
      process.execPath,
      [cliScript, '--data-dir', sourceDir, '--out', cliOutPath],
      { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(cliStdout).toContain('Exported');
    expect(cliStdout).toContain('backup:');
    expect(fs.existsSync(cliOutPath)).toBe(true);
    const cliBackups = fs.readdirSync(path.dirname(cliOutPath)).filter((f) => f.includes('.pre-export-') && f.endsWith('.bak'));
    expect(cliBackups.length).toBe(1);
    expect(fs.readFileSync(path.join(path.dirname(cliOutPath), cliBackups[0]!), 'utf8')).toBe('{"sentinel":"prior-cli-file"}\n');

    const cliLegacy = JSON.parse(fs.readFileSync(cliOutPath, 'utf8')) as LegacyStateExportDocument;
    expect(cliLegacy.schemaVersion).toBe(ORCH_SCHEMA);
    expect(cliLegacy.managed.version).toBe(1);
    expect(cliLegacy.managed.sessions).toHaveLength(4);
    // Only the fixture installs the diagnostic into a separate synthetic data folder.
    fs.mkdirSync(path.join(cliDir, 'orchestration'), { recursive: true });
    fs.copyFileSync(cliOutPath, path.join(cliDir, 'orchestration', 'state.json'), fs.constants.COPYFILE_EXCL);
    const cliStore = new OrchestrationStore(cliDir);
    expect(cliStore.readOnly).toBe(false);
    expect(cliStore.state.managed.sessions).toHaveLength(4);

    const cliDoc = cliLegacy.latticeAgentsExport;
    expect(cliDoc.format).toBe('lattice-agents-export');
    expect(cliDoc.version).toBe(2);
    expect(cliDoc.counts).toEqual(parsedDoc.counts);
    expect(cliDoc.agents).toEqual(parsedDoc.agents);
    expect(cliDoc.sessions).toEqual(parsedDoc.sessions);
    expect(cliDoc.aliases).toEqual(parsedDoc.aliases);
    // Live rollback export cleared agents_sqlite_authoritative ('1' -> '0') after writing parsedDoc;
    // all other metadata entries match identically between TS and CLI exports.
    expect(cliDoc.metadata.find((m) => m.key === 'agents_sqlite_authoritative')?.value).toBe('0');
    const stripAuthTransition = (entries: typeof cliDoc.metadata) =>
      entries.filter((m) => m.key !== 'agents_sqlite_authoritative' && m.key !== 'agents_sqlite:authority');
    expect(stripAuthTransition(cliDoc.metadata)).toEqual(stripAuthTransition(parsedDoc.metadata));
    expect(cliDoc.legacyCursorRecords).toEqual(parsedDoc.legacyCursorRecords);
  });

  it('guards OrchestrationStore startup against malformed or locked schema.json when switch is OFF, and never fences cutover data when agentsSqliteEnabled is ON (Orion Section 19)', () => {
    // 1. Malformed data/lattice/schema.json with switch OFF must NOT stop JSON-authoritative startup.
    const malformedDir = makeTempDir('lattice-s3b-malformed-');
    seedLegacyDataFiles(malformedDir);
    fs.mkdirSync(path.join(malformedDir, 'lattice'), { recursive: true });
    fs.writeFileSync(path.join(malformedDir, 'lattice', 'schema.json'), '{not valid json', 'utf8');
    const malformedStore = new OrchestrationStore(malformedDir);
    expect(malformedStore.readOnly).toBe(false);
    expect(() => malformedStore.save()).not.toThrow();

    // 2. Locked/unreadable data/lattice/schema.json (simulated via EISDIR) with switch OFF must NOT stop JSON-authoritative startup.
    const lockedDir = makeTempDir('lattice-s3b-locked-');
    seedLegacyDataFiles(lockedDir);
    fs.mkdirSync(path.join(lockedDir, 'lattice', 'schema.json'), { recursive: true });
    const lockedStore = new OrchestrationStore(lockedDir);
    expect(lockedStore.readOnly).toBe(false);
    expect(() => lockedStore.save()).not.toThrow();

    // 3. Authoritative build (agentsSqliteEnabled: true) opening its own cutover folder (with state.json fenced at schema 8) MUST NOT fence itself!
    const cutoverDir = makeTempDir('lattice-s3b-auth-on-');
    seedLegacyDataFiles(cutoverDir);
    const db = LatticeDb.open(cutoverDir);
    openDbs.push(db);
    const registry = new AgentRegistry(db);
    const authOnAgent = registry.createAgent({
      handle: 'auth-on-agent',
      displayName: 'Authoritative Agent',
      hue: 190,
      persona: 'Runs when SQLite authority is ON.',
      roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'claude',
    });
    saveOrchestrationStateToSqlite(db, {
      schemaVersion: ORCH_SCHEMA,
      bootCount: 1,
      managed: {
        version: 1,
        nextSeq: 1,
        sessions: [{
          id: 'cccccccccccccccccccccccccccccccc',
          key: 'managed:claude:cccccccccccccccccccccccccccccccc',
          version: 1,
          provider: 'claude',
          title: 'Authoritative Agent',
          cwd: 'C:\\Temp\\auth-on',
          agentId: authOnAgent.id,
          createdBy: 'user',
          kind: 'managed',
          binding: { executor: 'owned-process', writer: 'os' },
          config: { model: 'claude-sonnet-4-6', policy: 'workspace', trustRuntime: true },
          configVersion: 1,
          connection: 'disconnected',
          execution: 'idle',
          outcome: 'unreviewed',
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        }],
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
      updatedAt: '2026-12-06T00:00:00.000Z',
    } as any);
    executeAgentsSqliteCutover(cutoverDir, { db });

    // JSON-only build (default switch OFF) STILL refuses the cutover folder.
    const jsonOnlyStore = new OrchestrationStore(cutoverDir);
    expect(jsonOnlyStore.readOnly).toBe(true);
    expect(jsonOnlyStore.readOnlyReason).toContain('SQLite');

    // Authoritative build (agentsSqliteEnabled: true) opens its own cutover folder cleanly without fencing,
    // and authStore.save() writes SOLELY to SQLite without mutating fenced state.json!
    const fencedStateBefore = fs.readFileSync(path.join(cutoverDir, 'orchestration', 'state.json'));
    const authStore = new OrchestrationStore(cutoverDir, undefined, { agentsSqliteEnabled: true, sqliteDb: db });
    expect(authStore.readOnly).toBe(false);
    expect(authStore.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(() => authStore.save()).not.toThrow();
    expect(fs.readFileSync(path.join(cutoverDir, 'orchestration', 'state.json')).equals(fencedStateBefore)).toBe(true);

    // 4. Rollback safety: guarded export creates verified pre-overwrite backup, clears SQLite authority atomically,
    //    and allows JSON-only OrchestrationStore to open cleanly on the SAME cutover folder with readOnly === false!
    const rollbackExport = exportSqliteAgentsToLegacyStateJson(cutoverDir, { liveRollback: true, db });
    expect(rollbackExport.backupPath).toBeTruthy();
    expect(rollbackExport.authorityCleared).toBe(true);
    expect(fs.readFileSync(rollbackExport.backupPath!).equals(fencedStateBefore)).toBe(true);
    expect(readAgentsAuthorityMarker(cutoverDir)?.authoritative).toBe(false);
    const sameFolderRolledBackStore = new OrchestrationStore(cutoverDir);
    expect(sameFolderRolledBackStore.readOnly).toBe(false);
    expect(sameFolderRolledBackStore.state.schemaVersion).toBe(ORCH_SCHEMA);
    expect(sameFolderRolledBackStore.state.managed.sessions.some((s) => s.title === 'Authoritative Agent')).toBe(true);

    // Restoring the pre-overwrite backup restores the exact fenced state.json byte-for-byte.
    fs.copyFileSync(rollbackExport.backupPath!, path.join(cutoverDir, 'orchestration', 'state.json'));
    expect(fs.readFileSync(path.join(cutoverDir, 'orchestration', 'state.json')).equals(fencedStateBefore)).toBe(true);

    // 5. Cutover folder with malformed schema.json STILL refuses JSON-only build when agents-sqlite-authority.json is authoritative.
    const cutover2 = executeAgentsSqliteCutover(cutoverDir, { db });
    db.close();
    fs.writeFileSync(path.join(cutoverDir, 'lattice', 'schema.json'), '{broken', 'utf8');
    const compatWithBrokenSchema = checkAgentsCutoverCompatibility(cutoverDir, { agentsSqliteEnabled: false });
    expect(compatWithBrokenSchema.refused).toBe(true);
    expect(compatWithBrokenSchema.reason).toBe('agents_sqlite_authoritative');
    expect(compatWithBrokenSchema.message).toContain(cutover2.snapshotDir);
  });

  it('takes a verified cutover snapshot and refuses older builds with a clear recovery message explaining what to do', () => {
    // Stage 3B SQLite agent authority defaults OFF everywhere; Stage 3A read switch stays OFF in v1 and is reversible in v2.
    expect(readNativeHostFlags({}).agentRegistryRead).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' }).agentRegistryRead).toBe(false);
    expect(readNativeHostFlags({}).agentsSqlite).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }).agentsSqlite).toBe(false);
    expect(readNativeHostFlags({ LATTICE_NATIVE_HOSTS: 'on' }).agentsSqlite).toBe(false);
    expect(readNativeHostFlags({ LATTICE_NATIVE_AGENTS_SQLITE: 'on' }).agentsSqlite).toBe(true);
    expect(readNativeHostFlags({}).roomsSqlite).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }).roomsSqlite).toBe(false);

    const dataDir = makeTempDir('lattice-s3b-cutover-');
    const { stateFile, custodyFile, roomsFile } = seedLegacyDataFiles(dataDir);
    const originalStateBytes = fs.readFileSync(stateFile);
    const originalCustodyBytes = fs.readFileSync(custodyFile);
    const originalRoomsBytes = fs.readFileSync(roomsFile);

    const db = LatticeDb.open(dataDir);
    openDbs.push(db);
    const registry = new AgentRegistry(db);
    registry.createAgent({
      handle: 'cutover-agent',
      displayName: 'Cutover Agent',
      hue: 180,
      persona: 'Cutover rehearsal agent.',
      roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'claude',
    });

    const cutover = executeAgentsSqliteCutover(dataDir, {
      db,
      now: () => new Date('2026-12-06T03:00:00.000Z'),
    });

    // 1. Cutover snapshot contains verified copies of legacy JSON files + lossless export + manifest.
    expect(fs.existsSync(cutover.snapshotDir)).toBe(true);
    expect(fs.existsSync(cutover.manifestPath)).toBe(true);
    expect(fs.existsSync(cutover.agentsExportPath)).toBe(true);
    expect(fs.readFileSync(path.join(cutover.snapshotDir, 'orchestration', 'state.json')).equals(originalStateBytes)).toBe(true);
    expect(fs.readFileSync(path.join(cutover.snapshotDir, 'orchestration', 'custody.json')).equals(originalCustodyBytes)).toBe(true);
    expect(fs.readFileSync(path.join(cutover.snapshotDir, 'rooms', 'rooms.json')).equals(originalRoomsBytes)).toBe(true);

    // 2. Schema marker flipped durably so rollbackCompat refuses both v1 and older v2 builds.
    const marker = readLatticeSchemaMarker(dataDir);
    expect(marker?.ignoredByOlder).toBe(false);
    expect(marker?.minReader).toBe(LATTICE_AUTHORITY_MIN_READER);
    expect(marker?.sqliteOnlyFeatures).toContain(AGENTS_SQLITE_FEATURE);

    const states = readSchemaStates(dataDir);
    const v1Compat = rollbackCompat(states, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 } } });
    expect(v1Compat.ok).toBe(false);
    expect(v1Compat.problems.join(' ')).toContain('agents_sqlite');
    const olderV2Compat = rollbackCompat(states, { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: LATTICE_AUTHORITY_MIN_READER - 1 } } });
    expect(olderV2Compat.ok).toBe(false);

    // 3. Direct older-build open check returns a clear, actionable refusal message telling the user what to do.
    const compat = checkAgentsCutoverCompatibility(dataDir, { supportedReaderVersion: LATTICE_AUTHORITY_MIN_READER - 1 });
    expect(compat.refused).toBe(true);
    expect(compat.message).toContain('SQLite');
    expect(compat.message).toContain('export-agents-json.mjs');
    expect(compat.message).toContain(cutover.snapshotDir);

    // 4. OrchestrationStore refuses writes on the cutover folder with the actionable refusal message.
    const orchStore = new OrchestrationStore(dataDir);
    expect(orchStore.readOnly).toBe(true);
    expect(orchStore.readOnlyReason).toContain('SQLite');
    expect(orchStore.readOnlyReason).toContain('export-agents-json.mjs');
    expect(orchStore.readOnlyReason).toContain(cutover.snapshotDir);
    expect(() => orchStore.save()).toThrow(/SQLite/i);

    // 5. LatticeDb.open when schema marker demands a newer reader surfaces the clear refusal message on write attempts.
    db.close();
    const schemaPath = path.join(dataDir, 'lattice', 'schema.json');
    const rawMarker = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
    rawMarker.version = LATTICE_SCHEMA_VERSION + 1;
    rawMarker.minReader = LATTICE_SCHEMA_VERSION + 1;
    fs.writeFileSync(schemaPath, JSON.stringify(rawMarker, null, 2), 'utf8');

    const roDb = LatticeDb.open(dataDir);
    openDbs.push(roDb);
    expect(roDb.schemaTooNew).toBe(true);
    expect(roDb.readOnly).toBe(true);
    let caught: unknown;
    try {
      roDb.transaction(() => undefined);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LatticeDbError);
    expect((caught as LatticeDbError).code).toBe('SCHEMA_TOO_NEW');
    expect((caught as LatticeDbError).message).toContain('export-agents-json.mjs');
    expect((caught as LatticeDbError).message).toContain(cutover.snapshotDir);

    // Helper formatting check.
    const msg = formatOlderBuildCutoverRefusalMessage({
      dataDir,
      supportedReaderVersion: 4,
      requiredReaderVersion: 5,
      cutoverSnapshotPath: cutover.snapshotDir,
    });
    expect(msg).toContain('newer Lattice Aspect');
    expect(msg).toContain('export-agents-json.mjs');
    expect(msg).toContain(cutover.snapshotDir);
  });

  it('proves one persistent agent can hold two concurrent active sessions in separate real git worktrees with zero context crossing', () => {
    const repoDir = initTempGitRepo();
    const wtRoot = makeTempDir('lattice-s3b-worktrees-');
    const wtA = path.join(wtRoot, 'wt-a');
    const wtB = path.join(wtRoot, 'wt-b');
    runGit(repoDir, ['worktree', 'add', '-b', 'branch-a', wtA, 'HEAD']);
    runGit(repoDir, ['worktree', 'add', '-b', 'branch-b', wtB, 'HEAD']);

    const dataDir = makeTempDir('lattice-s3b-dual-');
    const db = LatticeDb.open(dataDir);
    openDbs.push(db);
    const registry = new AgentRegistry(db);

    const agent = registry.createAgent({
      handle: 'dual-worker',
      displayName: 'Dual Worktree Agent',
      hue: 201,
      persona: 'Works concurrently in two separate git worktrees without crossing context.',
      roleDefaults: {
        role: 'edit',
        policy: 'workspace',
        access: 'restricted',
        network: 'off',
        tools: ['git'],
        grants: ['skills'],
      },
      trustTier: 'trusted',
      preferredProvider: 'claude',
    });

    // Two concurrent write sessions for the SAME persistent agent and SAME provider in separate real worktrees.
    const sessA = registry.createSession({
      agentId: agent.id,
      projectId: 'proj_dual',
      hostId: 'host_local',
      worktreeId: 'wt_real_a',
      cwd: wtA,
      provider: 'claude',
      providerSessionId: 'claude-dual-sess-a',
      access: 'write',
      fencingEpoch: 1,
      custodyState: 'owned',
      state: 'running',
      vaultTrust: {
        vaultRoot: path.join(dataDir, 'vault-a'),
        projectId: 'proj_dual',
        mode: 'read_only',
        allowedNotesOrPaths: ['03 - Projects/BranchA.md'],
      },
      conversation: {
        conversationId: 'conv_dual_a',
        threadId: 'thread_dual_a',
        cursorSeq: 1,
        stoppedThroughSeq: 0,
        unseenFromSeq: 1,
        projectedMessageCount: 1,
      },
    });

    const sessB = registry.createSession({
      agentId: agent.id,
      projectId: 'proj_dual',
      hostId: 'host_local',
      worktreeId: 'wt_real_b',
      cwd: wtB,
      provider: 'claude',
      providerSessionId: 'claude-dual-sess-b',
      access: 'write',
      fencingEpoch: 1,
      custodyState: 'owned',
      state: 'running',
      vaultTrust: {
        vaultRoot: path.join(dataDir, 'vault-b'),
        projectId: 'proj_dual',
        mode: 'read_only',
        allowedNotesOrPaths: ['03 - Projects/BranchB.md'],
      },
      conversation: {
        conversationId: 'conv_dual_b',
        threadId: 'thread_dual_b',
        cursorSeq: 1,
        stoppedThroughSeq: 0,
        unseenFromSeq: 1,
        projectedMessageCount: 1,
      },
    });

    // 1. Both sessions belong to the SAME persistent agent and are concurrently active.
    const activeSessions = registry.listSessionsForAgent(agent.id, { activeOnly: true });
    expect(activeSessions.map((s) => s.id).sort()).toEqual([sessA.id, sessB.id].sort());
    expect(sessA.agentId).toBe(agent.id);
    expect(sessB.agentId).toBe(agent.id);
    expect(sessA.contextScopeHash).not.toBe(sessB.contextScopeHash);
    expect(sessA.isolation.custodyFenceKey).not.toBe(sessB.isolation.custodyFenceKey);
    expect(sessA.isolation.vaultTrustScope.allowedNotesOrPaths).toEqual(['03 - Projects/BranchA.md']);
    expect(sessB.isolation.vaultTrustScope.allowedNotesOrPaths).toEqual(['03 - Projects/BranchB.md']);
    expect(sessA.isolation.conversationSlice.conversationId).toBe('conv_dual_a');
    expect(sessB.isolation.conversationSlice.conversationId).toBe('conv_dual_b');

    // 2. Real git worktree filesystem isolation: edits in wtA never appear in wtB and vice versa.
    fs.writeFileSync(path.join(wtA, 'only-in-a.txt'), 'secret-context-A\n', 'utf8');
    fs.writeFileSync(path.join(wtB, 'only-in-b.txt'), 'secret-context-B\n', 'utf8');
    expect(fs.existsSync(path.join(wtB, 'only-in-a.txt'))).toBe(false);
    expect(fs.existsSync(path.join(wtA, 'only-in-b.txt'))).toBe(false);
    expect(runGit(wtA, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('branch-a');
    expect(runGit(wtB, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('branch-b');

    // 3. Separate SQLite conversation histories have zero cross-contamination.
    const nowIso = '2026-12-06T04:00:00.000Z';
    db.transaction((raw) => {
      raw
        .prepare(
          `INSERT INTO conversations(id, project_id, kind, title, participant_agent_ids_json, open_floor, revision, stopped_through_seq, last_seq, created_at, updated_at)
           VALUES ('conv_dual_a', 'proj_dual', 'direct', 'Worktree A Chat', ?, 0, 1, 0, 1, ?, ?)`,
        )
        .run(JSON.stringify([agent.id]), nowIso, nowIso);
      raw
        .prepare(
          `INSERT INTO conversations(id, project_id, kind, title, participant_agent_ids_json, open_floor, revision, stopped_through_seq, last_seq, created_at, updated_at)
           VALUES ('conv_dual_b', 'proj_dual', 'direct', 'Worktree B Chat', ?, 0, 1, 0, 1, ?, ?)`,
        )
        .run(JSON.stringify([agent.id]), nowIso, nowIso);
      raw
        .prepare(
          `INSERT INTO messages(id, conversation_id, seq, author_kind, author_id, body, mentioned_agent_ids_json, created_at)
           VALUES ('msg_a_1', 'conv_dual_a', 1, 'human', 'owner', 'Work ONLY on branch-a payload TOKEN_A', '[]', ?)`,
        )
        .run(nowIso);
      raw
        .prepare(
          `INSERT INTO messages(id, conversation_id, seq, author_kind, author_id, body, mentioned_agent_ids_json, created_at)
           VALUES ('msg_b_1', 'conv_dual_b', 1, 'human', 'owner', 'Work ONLY on branch-b payload TOKEN_B', '[]', ?)`,
        )
        .run(nowIso);
    });

    const msgsA = db.rawDb
      .prepare('SELECT body FROM messages WHERE conversation_id = ?')
      .all(sessA.conversationId!) as Array<{ body: string }>;
    const msgsB = db.rawDb
      .prepare('SELECT body FROM messages WHERE conversation_id = ?')
      .all(sessB.conversationId!) as Array<{ body: string }>;
    expect(msgsA.map((m) => m.body).join('\n')).toContain('TOKEN_A');
    expect(msgsA.map((m) => m.body).join('\n')).not.toContain('TOKEN_B');
    expect(msgsB.map((m) => m.body).join('\n')).toContain('TOKEN_B');
    expect(msgsB.map((m) => m.body).join('\n')).not.toContain('TOKEN_A');

    // 4. Write-fence conflict on wtA subdirectory fails with CONFLICT without affecting wtB;
    //    reusing Session A's providerSessionId fails with PROVIDER_SESSION_BUSY.
    let fenceErr: unknown;
    try {
      registry.createSession({
        agentId: agent.id,
        cwd: path.join(wtA, 'nested'),
        provider: 'claude',
        providerSessionId: 'claude-dual-sess-c',
        access: 'write',
        custodyState: 'reserved',
      });
    } catch (err) {
      fenceErr = err;
    }
    expect(fenceErr).toBeInstanceOf(AgentRegistryError);
    expect((fenceErr as AgentRegistryError).code).toBe('CONFLICT');

    let providerBusyErr: unknown;
    try {
      registry.createSession({
        agentId: agent.id,
        cwd: makeTempDir('lattice-s3b-wt-c-'),
        provider: 'claude',
        providerSessionId: 'claude-dual-sess-a',
        access: 'write',
        custodyState: 'reserved',
      });
    } catch (err) {
      providerBusyErr = err;
    }
    expect(providerBusyErr).toBeInstanceOf(AgentRegistryError);
    expect((providerBusyErr as AgentRegistryError).code).toBe('PROVIDER_SESSION_BUSY');

    // 5. Updating the PersistentAgent while both sessions run leaves BOTH frozen snapshots untouched.
    registry.updateAgent(agent.id, { displayName: 'Dual Worker v2', persona: 'Updated persona for future sessions only.' });
    expect(registry.getSession(sessA.id)!.isolation.identitySnapshot.displayName).toBe('Dual Worktree Agent');
    expect(registry.getSession(sessB.id)!.isolation.identitySnapshot.displayName).toBe('Dual Worktree Agent');
    expect(registry.getSession(sessA.id)!.isolation.identitySnapshot.configVersion).toBe(1);
    expect(registry.getSession(sessB.id)!.isolation.identitySnapshot.configVersion).toBe(1);

    // 5b. Vault direct-write shadow isolation: a direct_write_shadow lock on note A rejects conflicting writer without affecting wtB.
    const sharedVaultRoot = path.join(dataDir, 'shared-vault');
    const wtC = path.join(wtRoot, 'wt-c');
    runGit(repoDir, ['worktree', 'add', '-b', 'branch-c', wtC, 'HEAD']);
    const vaultSess1 = registry.createSession({
      agentId: agent.id,
      projectId: 'proj_dual',
      hostId: 'host_local',
      worktreeId: 'wt_real_c',
      cwd: wtC,
      provider: 'claude',
      providerSessionId: 'claude-dual-vault-1',
      access: 'write',
      custodyState: 'owned',
      state: 'running',
      vaultTrust: {
        vaultRoot: sharedVaultRoot,
        projectId: 'proj_dual',
        mode: 'direct_write_shadow',
        allowedNotesOrPaths: ['03 - Projects/SharedNote.md'],
      },
    });
    let vaultConflictErr: unknown;
    try {
      registry.createSession({
        agentId: agent.id,
        projectId: 'proj_dual',
        hostId: 'host_local',
        cwd: makeTempDir('lattice-s3b-wt-d-'),
        provider: 'claude',
        providerSessionId: 'claude-dual-vault-2',
        access: 'write',
        custodyState: 'reserved',
        vaultTrust: {
          vaultRoot: sharedVaultRoot,
          projectId: 'proj_dual',
          mode: 'direct_write_shadow',
          allowedNotesOrPaths: ['03 - Projects/SharedNote.md'],
        },
      });
    } catch (err) {
      vaultConflictErr = err;
    }
    expect(vaultConflictErr).toBeInstanceOf(AgentRegistryError);
    expect((vaultConflictErr as AgentRegistryError).code).toBe('VAULT_WRITE_CONFLICT');
    // Session B on wtB remains completely unaffected by the vault conflict!
    expect(registry.getSession(sessB.id)!.custodyState).toBe('owned');
    expect(registry.getSession(sessB.id)!.state).toBe('running');
    registry.releaseCustody(vaultSess1.id, {
      sessionId: vaultSess1.id,
      fencingEpoch: 1,
      source: 'verified_exit',
      verifiedBy: 'dual-test',
      confirmedAt: '2026-12-06T04:02:00.000Z',
    });

    // 6. Rotating provider session on Session A bumps ONLY Session A's fencingEpoch & providerSessionId
    //    while Session B retains its original fencingEpoch=1, providerSessionId, and owned custody on wtB!
    const rotated = registry.rotateProviderSession(sessA.id, {
      newProviderSessionId: 'claude-dual-sess-a-rotated',
      previousCustodyConfirmation: {
        sessionId: sessA.id,
        fencingEpoch: 1,
        source: 'verified_exit',
        verifiedBy: 'dual-test',
        confirmedAt: '2026-12-06T04:05:00.000Z',
      },
    });
    expect(rotated.previousSession.custodyState).toBe('released');
    expect(rotated.session.agentId).toBe(agent.id);
    expect(rotated.session.fencingEpoch).toBe(2);
    expect(rotated.session.providerSessionId).toBe('claude-dual-sess-a-rotated');
    expect(rotated.session.agentConfigVersion).toBe(2);
    expect(rotated.session.cwd).toBe(wtA);
    // Session B on wtB is 100% untouched!
    const sessBAfterRotate = registry.getSession(sessB.id)!;
    expect(sessBAfterRotate.custodyState).toBe('owned');
    expect(sessBAfterRotate.state).toBe('running');
    expect(sessBAfterRotate.fencingEpoch).toBe(1);
    expect(sessBAfterRotate.providerSessionId).toBe('claude-dual-sess-b');
    expect(sessBAfterRotate.cwd).toBe(wtB);
    expect(sessBAfterRotate.isolation.identitySnapshot.configVersion).toBe(1);

    // 7. Export in actual legacy state.json (after cutover) preserves all concurrent worktree sessions under the single persistent agent
    //    and round-trips cleanly back into SQLite.
    executeAgentsSqliteCutover(dataDir, { db });
    const exportResult = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true, db, allowRegistryOnlyConversion: true });
    expect(exportResult.agentsCount).toBe(1);
    expect(exportResult.sessionsCount).toBe(4);
    expect(exportResult.legacyState.schemaVersion).toBe(ORCH_SCHEMA);
    const exportedCwds = exportResult.legacyState.managed.sessions.map((s) => s.cwd);
    expect(exportedCwds).toContain(wtA);
    expect(exportedCwds).toContain(wtB);
    const dualVerifyDir = makeTempDir('lattice-s3b-dual-verify-');
    const dualVerifyDb = LatticeDb.open(dualVerifyDir);
    openDbs.push(dualVerifyDb);
    importAgentsExportIntoSqlite(dualVerifyDb, exportResult.legacyState);
    const dualCheck = verifyAgentsExportRoundTrip(db, exportResult.outputPath, dualVerifyDb);
    expect(dualCheck.legacySchemaValid).toBe(true);
    expect(dualCheck.lossless).toBe(true);
    expect(dualCheck.differences).toEqual([]);

    // Clean up git worktrees before tempDir removal.
    runGit(repoDir, ['worktree', 'remove', '--force', wtA]);
    runGit(repoDir, ['worktree', 'remove', '--force', wtB]);
    runGit(repoDir, ['worktree', 'remove', '--force', wtC]);
  });

  it('caps pre-export backups (.pre-export-*.bak) at 3 across repeated exports while keeping the newest backup verified', () => {
    const dataDir = makeTempDir('lattice-s3b-backup-cap-');
    const { stateFile } = seedLegacyDataFiles(dataDir);
    const db = LatticeDb.open(dataDir);
    openDbs.push(db);
    const registry = new AgentRegistry(db);
    registry.createAgent({
      handle: 'backup-cap-agent',
      displayName: 'Backup Cap Agent',
      hue: 120,
      persona: 'Verifies bounded pre-export backup retention.',
      roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'claude',
    });

    let lastBackupPath: string | undefined;
    for (let i = 1; i <= 5; i += 1) {
      const cutoverStamp = new Date(Date.parse('2026-12-06T05:00:00.000Z') + i * 2000 - 1000);
      executeAgentsSqliteCutover(dataDir, { db, now: () => cutoverStamp });
      const stamp = new Date(Date.parse('2026-12-06T05:00:00.000Z') + i * 2000);
      const res = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true, db, now: () => stamp, allowRegistryOnlyConversion: true });
      expect(res.verifiedOnDisk).toBe(true);
      expect(res.authorityCleared).toBe(true);
      expect(res.backupPath).toBeTruthy();
      lastBackupPath = res.backupPath;
    }

    const orchDir = path.dirname(stateFile);
    const entries = fs.readdirSync(orchDir);
    const preExportBackups = entries.filter((name) => name.startsWith('state.json.pre-export-') && name.endsWith('.bak'));
    const tempLeftovers = entries.filter((name) => name.includes('.tmp-'));

    expect(preExportBackups).toHaveLength(3);
    expect(lastBackupPath && fs.existsSync(lastBackupPath)).toBe(true);
    expect(tempLeftovers).toEqual([]);
  });
});

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

describe('Stage 3B A1 & A2: authoritative SQLite persistence and guarded agent export (TS + CLI)', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const cliScript = path.join(repoRoot, 'scripts', 'export-agents-json.mjs');

  it('refuses shadow-mode overwrite via BOTH CLI and TS when legacy-json is authoritative (stale/missing shadow row), preserving state.json SHA-256', () => {
    const dataDir = makeTempDir('lattice-s3b-a2-shadow-');
    const orchDir = path.join(dataDir, 'orchestration');
    fs.mkdirSync(orchDir, { recursive: true });
    const stateFile = path.join(orchDir, 'state.json');
    const nowIso = '2026-12-07T10:00:00.000Z';
    const liveSessionOne = {
      id: '11111111111111111111111111111111',
      key: 'managed:claude:11111111111111111111111111111111',
      version: 1,
      provider: 'claude',
      title: 'Fresh Authoritative JSON Title',
      cwd: 'C:\\Temp\\proj-a',
      createdBy: 'user',
      kind: 'managed',
      binding: { executor: 'owned-process', writer: 'os' },
      config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
      configVersion: 2,
      connection: 'disconnected',
      execution: 'idle',
      outcome: 'unreviewed',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const jsonOnlySessionTwo = {
      ...liveSessionOne,
      id: '22222222222222222222222222222222',
      key: 'managed:codex:22222222222222222222222222222222',
      provider: 'codex',
      title: 'JSON Only Missing From Shadow',
    };
    fs.writeFileSync(
      stateFile,
      `${JSON.stringify({
        schemaVersion: ORCH_SCHEMA,
        bootCount: 3,
        managed: {
          version: 1,
          nextSeq: 1,
          sessions: [liveSessionOne, jsonOnlySessionTwo],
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
        relationsRev: 1,
        updatedAt: nowIso,
      }, null, 2)}\n`,
      'utf8',
    );

    // Populate SQLite as a STALE shadow (missing session 2, stale title on session 1), with legacy-json STILL authoritative!
    const db = LatticeDb.open(dataDir);
    const registry = new AgentRegistry(db);
    const staleAgent = registry.createAgent({
      handle: 'stale-shadow-one',
      displayName: 'Stale Shadow Title',
      hue: 120,
      persona: 'Stale shadow row only.',
      roleDefaults: { role: 'review', policy: 'review', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'claude',
    });
    registry.createSession({
      agentId: staleAgent.id,
      hostId: 'host_local',
      cwd: 'C:\\Temp\\proj-a',
      provider: 'claude',
      access: 'read',
      custodyState: 'idle',
      state: 'idle',
    });
    db.close();

    const originalSha = sha256File(stateFile);
    const filesBefore = fs.readdirSync(orchDir).sort();

    // 1. TS live rollback export MUST refuse with CONFLICT before touching state.json or writing any backup.
    let tsErr: unknown;
    try {
      exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
    } catch (err) {
      tsErr = err;
    }
    expect(tsErr).toBeInstanceOf(Error);
    expect((tsErr as { code?: string }).code).toBe('CONFLICT');
    expect(sha256File(stateFile)).toBe(originalSha);
    expect(fs.readdirSync(orchDir).sort()).toEqual(filesBefore);

    // 2. Actual CLI live rollback export MUST exit non-zero and preserve state.json byte-for-byte with zero backups.
    const cli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback'], {
      encoding: 'utf8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(cli.status).not.toBe(0);
    expect(`${cli.stdout}\n${cli.stderr}`).toMatch(/authoritative|refus|conflict/i);
    expect(sha256File(stateFile)).toBe(originalSha);
    expect(fs.readdirSync(orchDir).sort()).toEqual(filesBefore);
  });

  it('refuses live/competing writer via BOTH CLI and TS when exclusive writer lock is held, preserving state.json SHA-256', async () => {
    const dataDir = makeTempDir('lattice-s3b-a2-locked-');
    const { stateFile } = seedLegacyDataFiles(dataDir);
    const orchDir = path.dirname(stateFile);

    const setupDb = LatticeDb.open(dataDir);
    const registry = new AgentRegistry(setupDb);
    registry.createAgent({
      handle: 'locked-auth-agent',
      displayName: 'Locked Authoritative Agent',
      hue: 210,
      persona: 'Held by an active writer.',
      roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'claude',
    });
    executeAgentsSqliteCutover(dataDir, { db: setupDb });
    setupDb.close();

    // Hold the exclusive OS + sync writer lock like a live running service.
    const activeOwner = await LatticePersistenceOwner.open(dataDir);
    try {
      const fencedSha = sha256File(stateFile);
      const filesBefore = fs.readdirSync(orchDir).sort();

      // 1. Offline TS call (without db) MUST refuse immediately with WRITER_LOCKED / CONFLICT.
      let tsErr: unknown;
      try {
        exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
      } catch (err) {
        tsErr = err;
      }
      expect(tsErr).toBeInstanceOf(Error);
      expect(['WRITER_LOCKED', 'CONFLICT']).toContain((tsErr as { code?: string }).code);
      expect(sha256File(stateFile)).toBe(fencedSha);
      expect(fs.readdirSync(orchDir).sort()).toEqual(filesBefore);

      // 2. Actual CLI live rollback export MUST refuse non-zero while writer lock is held.
      const cli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback'], {
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(cli.status).not.toBe(0);
      expect(`${cli.stdout}\n${cli.stderr}`).toMatch(/lock|writer|busy|conflict/i);
      expect(sha256File(stateFile)).toBe(fencedSha);
      expect(fs.readdirSync(orchDir).sort()).toEqual(filesBefore);
    } finally {
      await activeOwner.close();
    }
  });

  it('allows read-only diagnostic --out <other-file> export without mutating state.json or authority markers', () => {
    const dataDir = makeTempDir('lattice-s3b-a2-diag-');
    const { stateFile } = seedLegacyDataFiles(dataDir);
    const db = LatticeDb.open(dataDir);
    openDbs.push(db);
    const registry = new AgentRegistry(db);
    registry.createAgent({
      handle: 'diag-agent',
      displayName: 'Diagnostic Agent',
      hue: 155,
      persona: 'Used for read-only diagnostic export.',
      roleDefaults: { role: 'review', policy: 'review', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'claude',
    });
    executeAgentsSqliteCutover(dataDir, { db });
    db.close();

    const stateShaBefore = sha256File(stateFile);
    const markerPath = path.join(dataDir, 'lattice', 'agents-sqlite-authority.json');
    const markerShaBefore = sha256File(markerPath);

    const diagOutCli = path.join(makeTempDir('lattice-s3b-diag-out-'), 'diag-cli.json');
    const cli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--out', diagOutCli], {
      encoding: 'utf8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(cli.status).toBe(0);
    expect(fs.existsSync(diagOutCli)).toBe(true);
    const parsedCli = JSON.parse(fs.readFileSync(diagOutCli, 'utf8')) as LegacyStateExportDocument;
    expect(parsedCli.schemaVersion).toBe(ORCH_SCHEMA);
    expect(parsedCli.latticeAgentsExport.agents.some((a) => a.displayName === 'Diagnostic Agent')).toBe(true);

    const diagOutTs = path.join(makeTempDir('lattice-s3b-diag-ts-'), 'diag-ts.json');
    const tsRes = exportSqliteAgentsToJson(dataDir, { outputPath: diagOutTs });
    expect(tsRes.verifiedOnDisk).toBe(true);
    expect(fs.existsSync(diagOutTs)).toBe(true);

    // Neither live state.json nor authority marker was mutated by diagnostic export!
    expect(sha256File(stateFile)).toBe(stateShaBefore);
    expect(sha256File(markerPath)).toBe(markerShaBefore);
    expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);
  });

  it('proves full app-path agentsSqlite ON lifecycle, zero state.json mutation, restart persistence, refused-rollback fence, and HTTP + CLI recovery on the SAME data folder', async () => {
    const runLifecycle = async (recoveryMode: 'http' | 'cli') => {
      const root = makeTempDir(`lattice-s3b-a1-lifecycle-${recoveryMode}-`);
      const dataDir = path.join(root, 'data');
      const projectDir = path.join(root, 'project');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(projectDir, { recursive: true });
      const port = recoveryMode === 'http' ? 49461 : 49462;
      const origin = `http://127.0.0.1:${port}`;

      const openInstance = async (agentsSqlite: boolean) => {
        const config = loadConfig({ dataDir, port, roots: [projectDir] });
        const ctx = createContext(config, {
          seedReal: false,
          discoverVault: false,
          nativeHostFlags: {
            agentsSqlite,
            shadowDb: true,
          },
        });
        if (!ctx.store.state.projects.some((p) => p.id === 'proj_s3b')) {
          ctx.store.state.projects.push({
            id: 'proj_s3b',
            name: 'Stage 3B Project',
            rootPath: projectDir,
            archived: false,
            createdAt: '2026-12-07T00:00:00.000Z',
            updatedAt: '2026-12-07T00:00:00.000Z',
          } as any);
          ctx.store.save();
        }
        await ctx.nativeHosts?.start();
        const app = createApp(ctx);
        const headers = () => ({
          cookie: pageCookie(port, ctx.page.key).split(';')[0]!,
          origin,
          'x-agentic-os-approval': ctx.orchestration.approvalToken,
          'content-type': 'application/json',
        });
        const close = async () => {
          ctx.agentRegistryShadow?.stopStartupShadowImport();
          ctx.agentRegistryShadow?.stopDriftSchedule();
          await ctx.rooms.stop();
          await ctx.orchestration.stop();
          await ctx.agents.managed?.shutdown();
          await ctx.nativeHosts?.stop();
        };
        return { ctx, app, headers, close };
      };

      // 1. Boot with agentsSqlite: true -> cutover executes, status is truthful, POST export-sqlite refuses 409.
      const stateFile = path.join(dataDir, 'orchestration', 'state.json');
      const inst1 = await openInstance(true);
      let createdSessionId = '';
      let fencedStateSha = '';
      try {
        const storageStatusRes = await inst1.app.request(`${origin}/api/managed/storage-status`, {
          headers: inst1.headers(),
        });
        expect(storageStatusRes.status).toBe(200);
        const storageStatus = await storageStatusRes.json() as any;
        expect(storageStatus.readOnly).toBeNull();
        expect(storageStatus.storage.authoritativeStore).toBe('sqlite');
        expect(storageStatus.storage.backend).toBe('sqlite');
        expect(storageStatus.storage.canExport).toBe(false);

        const nativeStatus = inst1.ctx.nativeHosts!.status();
        expect((nativeStatus as any).agentsSqlite?.routing).toBe('sqlite-authoritative');
        expect((nativeStatus as any).agentsSqlite?.authoritativeStore).toBe('sqlite');
        expect(nativeStatus.tracks.find((t) => (t.id as string) === 'agents-sqlite')?.state).toBe('live-behind-switch');

        // Refuses live export while actively running SQLite authority (zero competing SQLite writer!).
        const activeExportRefusal = await inst1.app.request(`${origin}/api/managed/export-sqlite`, {
          method: 'POST',
          headers: inst1.headers(),
          body: JSON.stringify({ liveRollback: true }),
        });
        expect(activeExportRefusal.status).toBe(409);

        expect(fs.existsSync(stateFile)).toBe(true);
        const fencedParsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
        expect(fencedParsed.schemaVersion).toBe(ORCH_SCHEMA + 1);
        fencedStateSha = sha256File(stateFile);

        // Create session via HTTP route.
        const createRes = await inst1.app.request(`${origin}/api/managed/sessions`, {
          method: 'POST',
          headers: inst1.headers(),
          body: JSON.stringify({
            idempotencyKey: `s3b-create-${recoveryMode}-001`,
            provider: 'claude',
            title: 'Initial SQLite Agent',
            projectId: 'proj_s3b',
            config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
          }),
        });
        expect(createRes.status).toBe(200);
        const created = await createRes.json() as any;
        createdSessionId = created.id;
        expect(createdSessionId).toMatch(/^[a-f0-9]{32}$/);

        // Configure session via HTTP route.
        const cfgRes = await inst1.app.request(`${origin}/api/managed/sessions/${createdSessionId}/config`, {
          method: 'POST',
          headers: inst1.headers(),
          body: JSON.stringify({
            revision: created.configVersion,
            config: { model: 'claude-opus-4-6', policy: 'review', role: 'review', network: 'off', trustRuntime: true },
          }),
        });
        expect(cfgRes.status).toBe(200);
        const configured = await cfgRes.json() as any;
        expect(configured.config.model).toBe('claude-opus-4-6');

        // Rename session via ManagedSessions.rename().
        const renamed = await inst1.ctx.agents.managed!.rename(createdSessionId, 'SQLite Auth Renamed');
        expect(renamed.title).toBe('SQLite Auth Renamed');

        // Shadow import MUST be suppressed when SQLite is authoritative (zero clobber from fenced state.json!).
        inst1.ctx.agentRegistryShadow?.runStartupShadowImport({ force: true });
        expect(inst1.ctx.agents.managed!.get(createdSessionId).title).toBe('SQLite Auth Renamed');

        // orchestration/state.json MUST remain byte-for-byte untouched at its cutover fence!
        expect(sha256File(stateFile)).toBe(fencedStateSha);
      } finally {
        await inst1.close();
      }

      // 2. Restart ON -> verify full persistence in SQLite & zero shadow clobber & state.json still untouched.
      const inst2 = await openInstance(true);
      try {
        inst2.ctx.agentRegistryShadow?.runStartupShadowImport({ force: true });
        const loaded = inst2.ctx.agents.managed!.get(createdSessionId);
        expect(loaded.title).toBe('SQLite Auth Renamed');
        expect(loaded.config.model).toBe('claude-opus-4-6');
        expect(loaded.configVersion).toBe(2);
        expect(sha256File(stateFile)).toBe(fencedStateSha);
      } finally {
        await inst2.close();
      }

      // 3. Restart OFF -> verify refused-rollback read-only fence, then recover via HTTP or offline CLI.
      const inst3 = await openInstance(false);
      try {
        expect(inst3.ctx.orchestration.store.readOnly).toBe(true);
        const roStatusRes = await inst3.app.request(`${origin}/api/managed/storage-status`, {
          headers: inst3.headers(),
        });
        expect(roStatusRes.status).toBe(200);
        const roStatus = await roStatusRes.json() as any;
        expect(roStatus.readOnly).toBeTruthy();
        expect(roStatus.storage.authoritativeStore).toBe('refused-rollback');
        expect(roStatus.storage.canExport).toBe(true);
        expect((inst3.ctx.nativeHosts!.status() as any).agentsSqlite?.routing).toBe('refused-rollback');

        // Mutations refused while in refused-rollback.
        const blockedCreate = await inst3.app.request(`${origin}/api/managed/sessions`, {
          method: 'POST',
          headers: inst3.headers(),
          body: JSON.stringify({
            idempotencyKey: `s3b-blocked-${recoveryMode}-001`,
            provider: 'claude',
            title: 'Should Be Blocked',
            projectId: 'proj_s3b',
            config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
          }),
        });
        expect(blockedCreate.status).toBeGreaterThanOrEqual(400);

        if (recoveryMode === 'http') {
          const exportRes = await inst3.app.request(`${origin}/api/managed/export-sqlite`, {
            method: 'POST',
            headers: inst3.headers(),
            body: JSON.stringify({ liveRollback: true }),
          });
          expect(exportRes.status).toBe(200);
          const exportBody = await exportRes.json() as any;
          expect(exportBody.ok).toBe(true);
          expect(exportBody.reloaded).toBe(true);
          expect(exportBody.readOnly).toBeNull();
          expect(exportBody.storage.authoritativeStore).toBe('legacy-json');
          expect(exportBody.storage.canExport).toBe(false);

          // Second export immediately refuses 409 CONFLICT now that JSON is authoritative!
          const secondExport = await inst3.app.request(`${origin}/api/managed/export-sqlite`, {
            method: 'POST',
            headers: inst3.headers(),
            body: JSON.stringify({ liveRollback: true }),
          });
          expect(secondExport.status).toBe(409);
        }
      } finally {
        await inst3.close();
      }

      if (recoveryMode === 'cli') {
        const cli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback'], {
          encoding: 'utf8',
          timeout: 60_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        expect(cli.status).toBe(0);
      }

      // 4. Restart OFF on the SAME original data folder -> writable legacy-json with 100% session/config/action parity!
      const inst4 = await openInstance(false);
      try {
        expect(inst4.ctx.orchestration.store.readOnly).toBe(false);
        expect(inst4.ctx.orchestration.store.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
        const recovered = inst4.ctx.agents.managed!.get(createdSessionId);
        expect(recovered.title).toBe('SQLite Auth Renamed');
        expect(recovered.config.model).toBe('claude-opus-4-6');
        expect(recovered.configVersion).toBe(2);

        // Writable legacy-json: creating a new session succeeds and writes to state.json!
        const postRecoveryCreate = await inst4.app.request(`${origin}/api/managed/sessions`, {
          method: 'POST',
          headers: inst4.headers(),
          body: JSON.stringify({
            idempotencyKey: `s3b-post-recovery-${recoveryMode}-001`,
            provider: 'claude',
            title: 'Post-Recovery JSON Agent',
            projectId: 'proj_s3b',
            config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
          }),
        });
        expect(postRecoveryCreate.status).toBe(200);
        const stateAfterJson = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as any;
        expect(stateAfterJson.schemaVersion).toBe(ORCH_SCHEMA);
        expect(stateAfterJson.managed.sessions.some((s: any) => s.title === 'Post-Recovery JSON Agent')).toBe(true);
      } finally {
        await inst4.close();
      }
    };

    await runLifecycle('http');
    await runLifecycle('cli');
  }, 60_000);
});

describe('Batch A r3 safety regressions (O-1, O-2, O-3, O-5, O-6, BA-R2-1, BA-R2-2)', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const cliScript = path.join(repoRoot, 'scripts', 'export-agents-json.mjs');

  it('O-1: starts read-only fail-closed (never re-cutting over from fenced state.json) when lattice.sqlite is missing, restored to a pre-cutover copy, or has unreadable authority metadata', () => {
    const prepareCutoverFolder = (prefix: string) => {
      const dataDir = makeTempDir(prefix);
      seedLegacyDataFiles(dataDir);
      const db = LatticeDb.open(dataDir);
      const reg = new AgentRegistry(db);
      reg.createAgent({
        handle: 'o1-agent',
        displayName: 'O1 Guard Agent',
        hue: 165,
        persona: 'Tests O-1 fail-closed startup.',
        roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
        trustTier: 'standard',
        preferredProvider: 'claude',
      });
      // Snapshot pre-cutover DB before cutover commits authority.
      const preCutoverDbCopy = path.join(makeTempDir(`${prefix}precopy-`), 'pre-cutover.sqlite');
      db.close();
      fs.copyFileSync(path.join(dataDir, 'lattice', 'lattice.sqlite'), preCutoverDbCopy);

      const cutoverDb = LatticeDb.open(dataDir);
      executeAgentsSqliteCutover(dataDir, { db: cutoverDb });
      cutoverDb.close();
      return { dataDir, preCutoverDbCopy };
    };

    // Case 1: Missing lattice.sqlite after cutover -> ON startup MUST refuse read-only, never recreate/re-cut-over!
    {
      const { dataDir } = prepareCutoverFolder('lattice-o1-missing-');
      const dbPath = path.join(dataDir, 'lattice', 'lattice.sqlite');
      const statePath = path.join(dataDir, 'orchestration', 'state.json');
      const stateShaBefore = sha256File(statePath);
      fs.rmSync(dbPath, { force: true });
      fs.rmSync(`${dbPath}-wal`, { force: true });
      fs.rmSync(`${dbPath}-shm`, { force: true });

      const store = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(store.readOnly).toBe(true);
      expect(store.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(store.readOnlyReason).toMatch(/missing|sqlite|cutover/i);
      expect(() => store.save()).toThrow();
      expect(sha256File(statePath)).toBe(stateShaBefore);
      expect(fs.existsSync(dbPath)).toBe(false);
    }

    // Case 2: Restored pre-cutover non-authoritative lattice.sqlite copy -> ON startup MUST refuse read-only!
    {
      const { dataDir, preCutoverDbCopy } = prepareCutoverFolder('lattice-o1-restored-');
      const dbPath = path.join(dataDir, 'lattice', 'lattice.sqlite');
      const statePath = path.join(dataDir, 'orchestration', 'state.json');
      const stateShaBefore = sha256File(statePath);
      fs.rmSync(`${dbPath}-wal`, { force: true });
      fs.rmSync(`${dbPath}-shm`, { force: true });
      fs.copyFileSync(preCutoverDbCopy, dbPath);

      const store = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(store.readOnly).toBe(true);
      expect(store.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(store.readOnlyReason).toMatch(/pre-cutover|non-authoritative|disagree|cutover/i);
      expect(() => store.save()).toThrow();
      expect(sha256File(statePath)).toBe(stateShaBefore);
    }

    // Case 3: Unreadable/corrupted authority metadata inside lattice.sqlite -> ON startup MUST refuse read-only!
    {
      const { dataDir } = prepareCutoverFolder('lattice-o1-corrupt-meta-');
      const db = LatticeDb.open(dataDir);
      db.rawDb.exec("UPDATE metadata SET value = '{corrupt-json' WHERE key = 'agents_sqlite:authority'; UPDATE metadata SET value = '0' WHERE key = 'agents_sqlite_authoritative';");
      db.close();

      const store = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(store.readOnly).toBe(true);
      expect(store.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(store.readOnlyReason).toMatch(/metadata|unreadable|corrupt|malformed|authority/i);
      expect(() => store.save()).toThrow();
    }
  });

  it('O-2: raises minReader=6 and PRAGMA user_version=6 at cutover to block predecessor 7918636f (reads: 5) on BOTH SQLite and JSON while keeping OFF-mode shadow at minReader=1 and user_version=4', () => {
    expect(LATTICE_AUTHORITY_MIN_READER).toBe(6);
    expect(LATTICE_SCHEMA_VERSION).toBe(7);
    const declared = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'shared', 'data-schemas.json'), 'utf8'),
    ) as { stores: Record<string, number> };
    expect(declared.stores.lattice).toBe(LATTICE_SCHEMA_VERSION);

    // 1. OFF-mode shadow folder stays minReader=1, ignoredByOlder=true, user_version=4 (compatible with predecessor reads: 5).
    const offDir = makeTempDir('lattice-o2-off-');
    seedLegacyDataFiles(offDir);
    const offDb = LatticeDb.open(offDir);
    openDbs.push(offDb);
    const offMarker = readLatticeSchemaMarker(offDir);
    const offUserVer = Number((offDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    expect(offMarker?.version).toBe(LATTICE_SCHEMA_VERSION);
    expect(offMarker?.minReader).toBe(1);
    expect(offMarker?.ignoredByOlder).toBe(true);
    expect(offUserVer).toBe(4);
    expect(rollbackCompat(readSchemaStates(offDir), { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } }).ok).toBe(true);
    offDb.close();

    // 2. Cutover raises BOTH schema.json minReader=6 AND SQLite PRAGMA user_version=6.
    const cutDir = makeTempDir('lattice-o2-cutover-');
    seedLegacyDataFiles(cutDir);
    const cutDb = LatticeDb.open(cutDir);
    openDbs.push(cutDb);
    new AgentRegistry(cutDb).createAgent({
      handle: 'o2-fenced-agent',
      displayName: 'O2 Fenced Agent',
      hue: 220,
      persona: 'Fenced from older SQLite writers.',
      roleDefaults: { role: 'review', policy: 'review', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'claude',
    });
    executeAgentsSqliteCutover(cutDir, { db: cutDb });

    const cutMarker = readLatticeSchemaMarker(cutDir);
    const cutUserVer = Number((cutDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    expect(cutMarker?.version).toBe(LATTICE_SCHEMA_VERSION);
    expect(cutMarker?.minReader).toBe(6);
    expect(cutMarker?.ignoredByOlder).toBe(false);
    expect(cutMarker?.sqliteOnlyFeatures).toContain(AGENTS_SQLITE_FEATURE);
    expect(cutUserVer).toBe(6);
    cutDb.close();

    // Simulated predecessor 7918636f (supportedReaderVersion = 5, reads: 5) MUST refuse BOTH SQLite (minReader 6 > 5 AND user_version 6 > 5) AND JSON (schemaVersion 8 > 7)!
    const predecessorCompat = checkAgentsCutoverCompatibility(cutDir, { supportedReaderVersion: 5, agentsSqliteEnabled: true });
    expect(predecessorCompat.refused).toBe(true);
    expect(predecessorCompat.reason).toBe('schema_too_new');
    expect(rollbackCompat(readSchemaStates(cutDir), { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } }).ok).toBe(false);
    expect(rollbackCompat(readSchemaStates(cutDir), { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 6 } } }).ok).toBe(true);
    const fencedJson = JSON.parse(fs.readFileSync(path.join(cutDir, 'orchestration', 'state.json'), 'utf8')) as { schemaVersion: number };
    expect(fencedJson.schemaVersion).toBe(ORCH_SCHEMA + 1);

    // THIS build (LATTICE_SCHEMA_VERSION = 7) reopens its own user_version=6 cutover DB read-write cleanly without escalating to 7!
    const reopened = LatticeDb.open(cutDir);
    openDbs.push(reopened);
    expect(reopened.readOnly).toBe(false);
    expect(reopened.schemaTooNew).toBe(false);
    expect(reopened.schemaVersion).toBe(LATTICE_SCHEMA_VERSION);
    expect(Number((reopened.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(6);
    reopened.close();
  });

  it('BA-R2-1 + O-6: fails closed on injected fence write failure during cutover, missing fence on ON restart, and injected post-write export verify failure (restoring fenced state.json)', async () => {
    // 1. Injected fence write failure during cutover -> throws fail-closed, authority uncommitted, state.json intact!
    {
      const dataDir = makeTempDir('lattice-bar21-fence-fail-');
      const { stateFile } = seedLegacyDataFiles(dataDir);
      const stateShaBefore = sha256File(stateFile);
      const db = LatticeDb.open(dataDir);
      openDbs.push(db);
      new AgentRegistry(db).createAgent({
        handle: 'fence-fail-agent',
        displayName: 'Fence Fail Agent',
        hue: 100,
        persona: 'Tests fail-closed fence write.',
        roleDefaults: { role: 'review', policy: 'review', network: 'off' },
        trustTier: 'standard',
        preferredProvider: 'claude',
      });

      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          db,
          onBeforeFenceWrite: () => {
            throw new Error('Injected EACCES writing orchestration/state.json fence');
          },
        }),
      ).toThrow(/Injected EACCES/);

      // SQLite authority MUST remain uncommitted, marker file absent, state.json untouched!
      const authRow = db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'agents_sqlite_authoritative'").get() as { value?: string } | undefined;
      expect(authRow?.value).not.toBe('1');
      expect(readAgentsAuthorityMarker(dataDir)).toBeUndefined();
      expect(sha256File(stateFile)).toBe(stateShaBefore);
      db.close();
    }

    // 2. Missing legacy fence on ON restart -> OrchestrationStore MUST start read-only fail-closed!
    {
      const dataDir = makeTempDir('lattice-bar21-missing-fence-');
      const { stateFile } = seedLegacyDataFiles(dataDir);
      const db = LatticeDb.open(dataDir);
      openDbs.push(db);
      new AgentRegistry(db).createAgent({
        handle: 'missing-fence-agent',
        displayName: 'Missing Fence Agent',
        hue: 140,
        persona: 'Tests missing fence refusal on ON restart.',
        roleDefaults: { role: 'review', policy: 'review', network: 'off' },
        trustTier: 'standard',
        preferredProvider: 'claude',
      });
      executeAgentsSqliteCutover(dataDir, { db });
      db.close();

      // Remove fenced state.json while SQLite + authority marker still say authoritative.
      fs.rmSync(stateFile, { force: true });
      const missingFenceStore = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(missingFenceStore.readOnly).toBe(true);
      expect(missingFenceStore.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(missingFenceStore.readOnlyReason).toMatch(/fence|state\.json/i);
      expect(() => missingFenceStore.save()).toThrow();
    }

    // 2b. Interrupted cutover transition record (`agents-cutover-transition.json`) -> ON restart starts read-only fail-closed!
    {
      const dataDir = makeTempDir('lattice-bar21-transition-');
      seedLegacyDataFiles(dataDir);
      const db = LatticeDb.open(dataDir);
      openDbs.push(db);
      executeAgentsSqliteCutover(dataDir, { db });
      db.close();
      fs.writeFileSync(
        path.join(dataDir, 'lattice', 'agents-cutover-transition.json'),
        JSON.stringify({ version: 1, state: 'fencing', cutoverAt: '2026-12-07T00:00:00.000Z', snapshotDir: path.join(dataDir, 'snap') }, null, 2),
        'utf8',
      );
      const interruptedStore = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(interruptedStore.readOnly).toBe(true);
      expect(interruptedStore.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(interruptedStore.readOnlyReason).toMatch(/transition|interrupted/i);
      expect(() => interruptedStore.save()).toThrow();
    }

    // 3. O-6: Injected post-write export verify failure -> restores fenced state.json atomically and retains SQLite authority!
    {
      const dataDir = makeTempDir('lattice-o6-postwrite-fail-');
      const { stateFile } = seedLegacyDataFiles(dataDir);
      const db = LatticeDb.open(dataDir);
      openDbs.push(db);
      new AgentRegistry(db).createAgent({
        handle: 'o6-restore-agent',
        displayName: 'O6 Restore Agent',
        hue: 260,
        persona: 'Tests post-write export backup restoration.',
        roleDefaults: { role: 'review', policy: 'review', network: 'off' },
        trustTier: 'standard',
        preferredProvider: 'claude',
      });
      saveOrchestrationStateToSqlite(db, {
        schemaVersion: ORCH_SCHEMA,
        bootCount: 1,
        managed: {
          version: 1,
          nextSeq: 1,
          sessions: [{
            id: 'dddddddddddddddddddddddddddddddd',
            key: 'managed:claude:dddddddddddddddddddddddddddddddd',
            version: 1,
            provider: 'claude',
            title: 'O6 Restore Agent',
            cwd: 'C:\\Temp\\o6-restore',
            createdBy: 'user',
            kind: 'managed',
            binding: { executor: 'owned-process', writer: 'os' },
            config: { model: 'claude-sonnet-4-6', policy: 'review', trustRuntime: true },
            configVersion: 1,
            connection: 'disconnected',
            execution: 'idle',
            outcome: 'unreviewed',
            createdAt: '2026-12-07T00:00:00.000Z',
            updatedAt: '2026-12-07T00:00:00.000Z',
          }],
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
        updatedAt: '2026-12-07T00:00:00.000Z',
      } as any);
      executeAgentsSqliteCutover(dataDir, { db });
      const fencedShaBefore = sha256File(stateFile);

      let tsErr: unknown;
      try {
        exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true,
          db,
          onAfterTargetWrite: (outPath: string) => {
            fs.writeFileSync(outPath, '{"corrupted":"post-write-tamper"}\n', 'utf8');
          },
        });
      } catch (err) {
        tsErr = err;
      }
      expect(tsErr).toBeInstanceOf(Error);
      expect((tsErr as { code?: string }).code).toBe('EXPORT_VERIFICATION_FAILED');
      // Fenced state.json MUST be atomically restored to its exact pre-export bytes and SQLite authority retained!
      expect(sha256File(stateFile)).toBe(fencedShaBefore);
      const authRow = db.rawDb.prepare("SELECT value FROM metadata WHERE key = 'agents_sqlite_authoritative'").get() as { value?: string } | undefined;
      expect(authRow?.value).toBe('1');
      expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);
      db.close();

      // Same O-6 test via CLI module export (`exportAgentsFromSqliteCli`).
      const cliMod = await import('../../scripts/export-agents-json.mjs');
      let cliErr: unknown;
      try {
        (cliMod.exportAgentsFromSqliteCli as any)({
          liveRollback: true,
          dataDir,
          onAfterTargetWrite: (outPath: string) => {
            fs.writeFileSync(outPath, '{"corrupted":"cli-post-write-tamper"}\n', 'utf8');
          },
        });
      } catch (err) {
        cliErr = err;
      }
      expect(cliErr).toBeInstanceOf(Error);
      expect((cliErr as { code?: string }).code).toBe('EXPORT_VERIFICATION_FAILED');
      expect(sha256File(stateFile)).toBe(fencedShaBefore);
      expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);
    }
  });

  it('BA-R2-2 + O-3 + O-5: preserves independent multi-session archive lifecycle, unknown/interrupted execution states, and all operational collections across HTTP + CLI rollback while refusing tampered state.json', async () => {
    const runMultiSessionRollback = async (recoveryMode: 'http' | 'cli') => {
      const root = makeTempDir(`lattice-bar22-${recoveryMode}-`);
      const dataDir = path.join(root, 'data');
      const projectDir = initTempGitRepo();
      fs.mkdirSync(dataDir, { recursive: true });
      const port = recoveryMode === 'http' ? 49471 : 49472;
      const origin = `http://127.0.0.1:${port}`;

      const openInstance = async (agentsSqlite: boolean) => {
        const config = loadConfig({ dataDir, port, roots: [projectDir] });
        const ctx = createContext(config, {
          seedReal: false,
          discoverVault: false,
          nativeHostFlags: { agentsSqlite, shadowDb: true },
        });
        if (!ctx.store.state.projects.some((p) => p.id === 'proj_bar22')) {
          ctx.store.state.projects.push({
            id: 'proj_bar22',
            name: 'BA-R2-2 Git Project',
            rootPath: projectDir,
            archived: false,
            createdAt: '2026-12-07T00:00:00.000Z',
            updatedAt: '2026-12-07T00:00:00.000Z',
          } as any);
          ctx.store.save();
        }
        await ctx.nativeHosts?.start();
        const app = createApp(ctx);
        const headers = () => ({
          cookie: pageCookie(port, ctx.page.key).split(';')[0]!,
          origin,
          'x-agentic-os-approval': ctx.orchestration.approvalToken,
          'content-type': 'application/json',
        });
        const close = async () => {
          ctx.agentRegistryShadow?.stopStartupShadowImport();
          ctx.agentRegistryShadow?.stopDriftSchedule();
          await ctx.rooms.stop();
          await ctx.orchestration.stop();
          await ctx.agents.managed?.shutdown();
          await ctx.nativeHosts?.stop();
        };
        return { ctx, app, headers, close };
      };

      const stateFile = path.join(dataDir, 'orchestration', 'state.json');
      let primaryId = '';
      let secondaryId = '';
      let expectedAttentionMarks: Record<string, unknown> = {};
      let expectedUsage: Record<string, unknown> = {};
      let expectedAssociations: unknown[] = [];
      let expectedLinks: unknown[] = [];
      let expectedRelationsRev = 0;

      // 1. Boot ON, create S1 + second session S2 in a separate git worktree, set execution unknown/interrupted + operational state, archive S1 ONLY!
      const inst1 = await openInstance(true);
      try {
        const createRes = await inst1.app.request(`${origin}/api/managed/sessions`, {
          method: 'POST',
          headers: inst1.headers(),
          body: JSON.stringify({
            idempotencyKey: `bar22-s1-${recoveryMode}`,
            provider: 'claude',
            title: 'Primary Builder S1',
            projectId: 'proj_bar22',
            config: { model: 'claude-sonnet-4-6', policy: 'workspace', role: 'edit', network: 'off', trustRuntime: true },
          }),
        });
        expect(createRes.status).toBe(200);
        const s1 = await createRes.json() as any;
        primaryId = s1.id;

        const secondRes = await inst1.app.request(`${origin}/api/managed/sessions/${primaryId}/second-session`, {
          method: 'POST',
          headers: inst1.headers(),
          body: JSON.stringify({
            idempotencyKey: `bar22-s2-${recoveryMode}`,
            title: 'Secondary Worker S2',
            trustRuntime: true,
          }),
        });
        expect(secondRes.status).toBe(200);
        const s2Body = await secondRes.json() as any;
        secondaryId = s2Body.session?.id ?? s2Body.id;
        expect(secondaryId).toBeTruthy();
        expect(secondaryId).not.toBe(primaryId);

        // Mutate execution states ('interrupted' on S1 so it can be archived via ManagedSessions.archive, 'unknown' on active S2) + all operational collections in authoritative SQLite!
        inst1.ctx.orchestration.store.mutate((st) => {
          const sess1 = st.managed.sessions.find((s) => s.id === primaryId)!;
          const sess2 = st.managed.sessions.find((s) => s.id === secondaryId)!;
          sess1.execution = 'interrupted';
          sess2.execution = 'unknown';
          st.attentionMarks = {
            'attn-o3-1': { state: 'snoozed', at: '2026-12-07T11:00:00.000Z', until: '2026-12-07T12:00:00.000Z' },
          };
          st.usage = {
            claude: { observedAt: '2026-12-07T11:05:00.000Z', info: { remaining: 82 } },
          };
          st.associations = [
            { id: 'assoc-o3-1', projectId: 'proj_bar22', agentKey: sess2.key, addedAt: '2026-12-07T11:00:00.000Z' } as any,
          ];
          st.links = [
            { id: 'link-o3-1', projectId: 'proj_bar22', from: sess1.key, to: sess2.key, kind: 'review-with', createdAt: '2026-12-07T11:00:00.000Z' } as any,
          ];
          st.relationsRev = 7;
          expectedAttentionMarks = structuredClone(st.attentionMarks);
          expectedUsage = structuredClone(st.usage);
          expectedAssociations = structuredClone(st.associations);
          expectedLinks = structuredClone(st.links);
          expectedRelationsRev = st.relationsRev;
        });

        // Archive S1 ALONE while S2 remains active!
        const archivedS1 = await inst1.ctx.agents.managed!.archive(primaryId);
        expect(archivedS1.archivedAt).toBeTruthy();
        expect(inst1.ctx.agents.managed!.get(secondaryId).archivedAt).toBeUndefined();
      } finally {
        await inst1.close();
      }

      // 2. O-5: Tampering fenced state.json before export MUST refuse CONFLICT (both TS & CLI) leaving state.json untouched!
      const genuineFencedBytes = fs.readFileSync(stateFile);
      const tamperedContent = `${JSON.stringify({ schemaVersion: ORCH_SCHEMA, bootCount: 99, managed: { version: 1, sessions: [], actions: [], events: [], requests: [], nextSeq: 1 }, dispatches: [], roles: [], attentionMarks: {}, usage: {}, associations: [], links: [], relationsRev: 0, updatedAt: '2026-12-07T11:10:00.000Z' }, null, 2)}\n`;
      fs.writeFileSync(stateFile, tamperedContent, 'utf8');
      const tamperedSha = sha256File(stateFile);

      let o5TsErr: unknown;
      try {
        exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
      } catch (err) {
        o5TsErr = err;
      }
      expect(o5TsErr).toBeInstanceOf(Error);
      expect((o5TsErr as { code?: string }).code).toBe('CONFLICT');
      expect(sha256File(stateFile)).toBe(tamperedSha);

      const o5Cli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback'], {
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(o5Cli.status).not.toBe(0);
      expect(sha256File(stateFile)).toBe(tamperedSha);

      // Restore genuine fenced state.json and execute rollback via HTTP or CLI.
      fs.writeFileSync(stateFile, genuineFencedBytes);

      if (recoveryMode === 'http') {
        const instRo = await openInstance(false);
        try {
          expect(instRo.ctx.orchestration.store.readOnly).toBe(true);
          const exportRes = await instRo.app.request(`${origin}/api/managed/export-sqlite`, {
            method: 'POST',
            headers: instRo.headers(),
            body: JSON.stringify({ liveRollback: true }),
          });
          expect(exportRes.status).toBe(200);
          const exportBody = await exportRes.json() as any;
          expect(exportBody.ok).toBe(true);
          expect(exportBody.reloaded).toBe(true);
        } finally {
          await instRo.close();
        }
      } else {
        const cli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback'], {
          encoding: 'utf8',
          timeout: 60_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        expect(cli.status).toBe(0);
      }

      // 3. Reopen OFF on the SAME data folder -> S1 archived, S2 STILL ACTIVE, execution 'unknown'/'interrupted' verbatim, ALL operational collections 100% preserved!
      const instFinal = await openInstance(false);
      try {
        expect(instFinal.ctx.orchestration.store.readOnly).toBe(false);
        const loadedS1 = instFinal.ctx.agents.managed!.get(primaryId);
        const loadedS2 = instFinal.ctx.agents.managed!.get(secondaryId);
        expect(loadedS1.archivedAt).toBeTruthy();
        expect(loadedS2.archivedAt).toBeUndefined();
        expect(loadedS1.execution).toBe('interrupted');
        expect(loadedS2.execution).toBe('unknown');
        expect(loadedS2.parentSessionId).toBe(primaryId);
        expect(loadedS2.agentId).toBeTruthy();
        expect(loadedS2.cwd).not.toBe(loadedS1.cwd);

        expect(instFinal.ctx.orchestration.store.state.attentionMarks).toEqual(expectedAttentionMarks);
        expect(instFinal.ctx.orchestration.store.state.usage).toEqual(expectedUsage);
        expect(instFinal.ctx.orchestration.store.state.associations).toEqual(expectedAssociations);
        expect(instFinal.ctx.orchestration.store.state.links).toEqual(expectedLinks);
        expect(instFinal.ctx.orchestration.store.state.relationsRev).toBe(expectedRelationsRev);
      } finally {
        await instFinal.close();
      }
    };

    await runMultiSessionRollback('http');
    await runMultiSessionRollback('cli');
  }, 90_000);

  it('Section 42 HOLD: refuses mismatched DB/file cutover identity, missing/corrupt authoritative full state, and reports UNRESOLVED RECOVERY REQUIRED when post-write restore fails', async () => {
    const makeProdCutoverDir = (prefix: string, title: string, stamp: string) => {
      const dataDir = makeTempDir(prefix);
      const { stateFile } = seedLegacyDataFiles(dataDir);
      const db = LatticeDb.open(dataDir);
      const orchState = {
        schemaVersion: ORCH_SCHEMA,
        bootCount: 2,
        managed: {
          version: 1 as const,
          nextSeq: 5,
          sessions: [{
            id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            key: 'managed:claude:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            version: 1 as const,
            provider: 'claude' as const,
            title,
            cwd: 'C:\\Temp\\sec42-proj',
            createdBy: 'user' as const,
            kind: 'managed' as const,
            binding: { executor: 'owned-process' as const, writer: 'os' as const },
            config: { model: 'claude-sonnet-4-6', policy: 'review' as const, trustRuntime: true },
            configVersion: 1,
            connection: 'disconnected' as const,
            execution: 'idle' as const,
            outcome: 'unreviewed' as const,
            createdAt: stamp,
            updatedAt: stamp,
          }],
          actions: [{ id: 'act-1', sessionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', kind: 'prompt' as const, status: 'done' as const, createdAt: stamp }],
          events: [],
          requests: [],
        },
        dispatches: [],
        roles: [],
        attentionMarks: { 'sec42:mark': { state: 'acknowledged' as const, at: stamp } },
        usage: {},
        associations: [],
        links: [],
        relationsRev: 2,
        updatedAt: stamp,
      };
      const res = ensureAgentsSqliteCutover(dataDir, db, orchState as any, {
        now: () => new Date(stamp),
      });
      db.close();
      return { dataDir, stateFile, cutover: res.cutover! };
    };

    // (a) Replace DB with a DIFFERENT authoritative cutover while local agents-sqlite-authority.json & state.json fence agree ->
    //     BOTH ON startup (readOnly) AND live HTTP/TS/CLI export MUST refuse CONFLICT leaving state.json untouched!
    {
      const folderA = makeProdCutoverDir('lattice-sec42-a-', 'Folder A Agent', '2026-12-07T12:00:00.000Z');
      const folderB = makeProdCutoverDir('lattice-sec42-b-', 'Folder B Agent', '2026-12-07T12:05:00.000Z');

      const dbPathA = path.join(folderA.dataDir, 'lattice', 'lattice.sqlite');
      const dbPathB = path.join(folderB.dataDir, 'lattice', 'lattice.sqlite');
      fs.rmSync(`${dbPathA}-wal`, { force: true });
      fs.rmSync(`${dbPathA}-shm`, { force: true });
      fs.copyFileSync(dbPathB, dbPathA);

      const stateShaBefore = sha256File(folderA.stateFile);

      // ON startup refuses fail-closed!
      const onStore = new OrchestrationStore(folderA.dataDir, undefined, { agentsSqliteEnabled: true });
      expect(onStore.readOnly).toBe(true);
      expect(onStore.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(onStore.readOnlyReason).toMatch(/cutover|identity|match|disagree/i);
      expect(sha256File(folderA.stateFile)).toBe(stateShaBefore);

      // Direct TS live rollback export refuses CONFLICT!
      let tsErr: unknown;
      try {
        exportSqliteAgentsToLegacyStateJson(folderA.dataDir, { liveRollback: true });
      } catch (err) {
        tsErr = err;
      }
      expect(tsErr).toBeInstanceOf(Error);
      expect((tsErr as { code?: string }).code).toBe('CONFLICT');
      expect(sha256File(folderA.stateFile)).toBe(stateShaBefore);

      // HTTP POST /api/managed/export-sqlite refuses 409 CONFLICT!
      const port = 49477;
      const origin = `http://127.0.0.1:${port}`;
      const config = loadConfig({ dataDir: folderA.dataDir, port, roots: [] });
      const ctx = createContext(config, {
        seedReal: false,
        discoverVault: false,
        nativeHostFlags: { agentsSqlite: false, shadowDb: true },
      });
      try {
        await ctx.nativeHosts?.start();
        const app = createApp(ctx);
        const httpRes = await app.request(`${origin}/api/managed/export-sqlite`, {
          method: 'POST',
          headers: {
            cookie: pageCookie(port, ctx.page.key).split(';')[0]!,
            origin,
            'x-agentic-os-approval': ctx.orchestration.approvalToken,
            'content-type': 'application/json',
          },
          body: '{}',
        });
        expect(httpRes.status).toBe(409);
        const httpBody = await httpRes.json() as { code?: string; error?: string };
        expect(httpBody.code).toBe('CONFLICT');
        expect(sha256File(folderA.stateFile)).toBe(stateShaBefore);
      } finally {
        ctx.agentRegistryShadow?.stopStartupShadowImport();
        ctx.agentRegistryShadow?.stopDriftSchedule();
        await ctx.rooms.stop();
        await ctx.orchestration.stop();
        await ctx.agents.managed?.shutdown();
        await ctx.nativeHosts?.stop();
      }

      // CLI live rollback export refuses non-zero!
      const cli = spawnSync(process.execPath, [cliScript, '--data-dir', folderA.dataDir, '--live-rollback'], {
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(cli.status).not.toBe(0);
      expect(sha256File(folderA.stateFile)).toBe(stateShaBefore);
    }

    // (b) Delete or corrupt `agents_store:orchestration_state` while production authority markers remain ->
    //     BOTH ON startup (readOnly) AND live TS/CLI export refuse without replacing state.json!
    for (const mode of ['deleted', 'malformed'] as const) {
      const folder = makeProdCutoverDir(`lattice-sec42-${mode}-`, `Strict ${mode} Agent`, '2026-12-07T12:10:00.000Z');
      const stateShaBefore = sha256File(folder.stateFile);
      const db = LatticeDb.open(folder.dataDir);
      if (mode === 'deleted') {
        db.rawDb.exec("DELETE FROM metadata WHERE key = 'agents_store:orchestration_state';");
      } else {
        db.rawDb.prepare("UPDATE metadata SET value = ? WHERE key = 'agents_store:orchestration_state'").run(
          JSON.stringify({ schemaVersion: 7, managed: { version: 1, sessions: 'not-an-array', actions: [], events: [], requests: [], nextSeq: 1 } }),
        );
      }
      expect(() => loadOrchestrationStateFromSqlite(db)).toThrow();
      let loadErr: unknown;
      try {
        loadOrchestrationStateFromSqlite(db);
      } catch (err) {
        loadErr = err;
      }
      expect((loadErr as { code?: string }).code).toBe('CORRUPT_AUTHORITATIVE_STATE');
      db.close();

      // ON startup MUST fail closed read-only!
      const onStore = new OrchestrationStore(folder.dataDir, undefined, { agentsSqliteEnabled: true });
      expect(onStore.readOnly).toBe(true);
      expect(onStore.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(sha256File(folder.stateFile)).toBe(stateShaBefore);

      // TS live rollback export MUST refuse without touching state.json!
      let exportErr: unknown;
      try {
        exportSqliteAgentsToLegacyStateJson(folder.dataDir, { liveRollback: true });
      } catch (err) {
        exportErr = err;
      }
      expect(exportErr).toBeInstanceOf(Error);
      expect(['CORRUPT_AUTHORITATIVE_STATE', 'EXPORT_VERIFICATION_FAILED']).toContain((exportErr as { code?: string }).code);
      expect(sha256File(folder.stateFile)).toBe(stateShaBefore);

      // CLI live rollback export MUST refuse non-zero without touching state.json!
      const cli = spawnSync(process.execPath, [cliScript, '--data-dir', folder.dataDir, '--live-rollback'], {
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(cli.status).not.toBe(0);
      expect(sha256File(folder.stateFile)).toBe(stateShaBefore);
    }

    // (c) Restore-failure during failed post-write verification reports UNRESOLVED RECOVERY REQUIRED (both TS & CLI)!
    {
      const folder = makeProdCutoverDir('lattice-sec42-restore-fail-', 'Restore Fail Agent', '2026-12-07T12:15:00.000Z');
      const orchDir = path.dirname(folder.stateFile);
      const originalFencedBytes = fs.readFileSync(folder.stateFile);

      // TS restore failure: tamper output AND delete pre-export backup inside onAfterTargetWrite.
      let tsErr: unknown;
      try {
        exportSqliteAgentsToLegacyStateJson(folder.dataDir, { liveRollback: true,
          onAfterTargetWrite: (outPath: string) => {
            fs.writeFileSync(outPath, '{"corrupt":"post-write"}\n', 'utf8');
            for (const f of fs.readdirSync(orchDir)) {
              if (f.includes('.pre-export-') && f.endsWith('.bak')) {
                fs.rmSync(path.join(orchDir, f), { force: true });
              }
            }
          },
        });
      } catch (err) {
        tsErr = err;
      }
      expect(tsErr).toBeInstanceOf(Error);
      expect((tsErr as Error).message).toContain('UNRESOLVED RECOVERY REQUIRED');
      expect((tsErr as Error).message).not.toMatch(/restored fenced orchestration\/state\.json from backup/i);

      // Restore genuine fence and test CLI restore failure identically!
      fs.writeFileSync(folder.stateFile, originalFencedBytes);
      const cliMod = await import('../../scripts/export-agents-json.mjs');
      let cliErr: unknown;
      try {
        (cliMod.exportAgentsFromSqliteCli as any)({
          liveRollback: true,
          dataDir: folder.dataDir,
          onAfterTargetWrite: (outPath: string) => {
            fs.writeFileSync(outPath, '{"corrupt":"cli-post-write"}\n', 'utf8');
            for (const f of fs.readdirSync(orchDir)) {
              if (f.includes('.pre-export-') && f.endsWith('.bak')) {
                fs.rmSync(path.join(orchDir, f), { force: true });
              }
            }
          },
        });
      } catch (err) {
        cliErr = err;
      }
      expect(cliErr).toBeInstanceOf(Error);
      expect((cliErr as Error).message).toContain('UNRESOLVED RECOVERY REQUIRED');
      expect((cliErr as Error).message).not.toMatch(/restored fenced orchestration\/state\.json from backup/i);
    }
  });

  it('P-2: recovers safely and idempotently across all 3 agents cutover crash boundaries, restores v5 compatibility floor (while preserving v6 when rooms_sqlite is active), and fails closed on ambiguous snapshot', () => {
    const seedRobinV5Folder = (prefix: string, withRoomsAuthority = false) => {
      const dataDir = makeTempDir(prefix);
      const { stateFile } = seedLegacyDataFiles(dataDir);
      const ts = '2026-12-06T09:00:00.000Z';
      const db = LatticeDb.open(dataDir);
      db.rawDb.prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('sqlite_only_features', ?)").run(
        JSON.stringify(withRoomsAuthority ? ['orchestration_v2', 'worktree_pool', 'rooms_sqlite'] : ['orchestration_v2', 'worktree_pool']),
      );
      if (withRoomsAuthority) {
        db.rawDb.prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('rooms_sqlite_authoritative', '1')").run();
        db.rawDb.exec('PRAGMA user_version = 6;');
      }
      db.close();
      writeLatticeSchemaMarker(dataDir, {
        store: 'lattice',
        version: withRoomsAuthority ? 6 : 5,
        minReader: withRoomsAuthority ? 6 : 5,
        ignoredByOlder: false,
        writtenAt: ts,
        sqliteOnlyFeatures: withRoomsAuthority ? ['orchestration_v2', 'worktree_pool', 'rooms_sqlite'] : ['orchestration_v2', 'worktree_pool'],
      });
      return { dataDir, stateFile };
    };

    const makeSampleOrchState = (title: string, stamp: string) => ({
      schemaVersion: ORCH_SCHEMA,
      bootCount: 3,
      managed: {
        version: 1 as const,
        nextSeq: 1,
        sessions: [{
          id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          key: 'managed:claude:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          version: 1 as const,
          provider: 'claude' as const,
          title,
          cwd: 'C:\\Temp\\p2-proj',
          createdBy: 'user' as const,
          kind: 'managed' as const,
          binding: { executor: 'owned-process' as const, writer: 'os' as const },
          config: { model: 'claude-sonnet-4-6', policy: 'review' as const, trustRuntime: true },
          configVersion: 1,
          connection: 'disconnected' as const,
          execution: 'idle' as const,
          outcome: 'unreviewed' as const,
          createdAt: stamp,
          updatedAt: stamp,
        }],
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
      relationsRev: 1,
      updatedAt: stamp,
    });

    const target7918636f = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };

    // Boundary 1: Inline fence-fault BEFORE DB commit -> cleanly undoes state.json AND restores minReader: 5 & user_version: 4!
    {
      const { dataDir, stateFile } = seedRobinV5Folder('lattice-p2-b1-inline-');
      const stateShaBefore = sha256File(stateFile);
      const db = LatticeDb.open(dataDir);
      openDbs.push(db);
      saveOrchestrationStateToSqlite(db, makeSampleOrchState('Boundary 1 Agent', '2026-12-07T13:00:00.000Z') as any);
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          db,
          onBeforeFenceWrite: () => {
            throw new Error('Injected fence fault before write');
          },
        }),
      ).toThrow(/Injected fence fault/);
      expect(sha256File(stateFile)).toBe(stateShaBefore);
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(5);
      expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).not.toContain('agents_sqlite');
      expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      expect(rollbackCompat(readSchemaStates(dataDir), target7918636f).ok).toBe(true);
      db.close();
    }

    // Boundary 1b: Hard crash BEFORE fence write (state: 'fencing' journal + minReader: 6 + pre-cutover state.json) ->
    // OFF startup recovers cleanly to writable legacy-json, restores minReader: 5 & user_version: 4, clears journal, idempotent!
    {
      const { dataDir, stateFile } = seedRobinV5Folder('lattice-p2-b1-crash-');
      const stateShaBefore = sha256File(stateFile);
      const snapDir = path.join(dataDir, 'lattice', 'cutover-snapshots', 'agents-cutover-crash-before-fence');
      fs.mkdirSync(path.join(snapDir, 'orchestration'), { recursive: true });
      fs.copyFileSync(stateFile, path.join(snapDir, 'orchestration', 'state.json'));

      const db = LatticeDb.open(dataDir);
      const priorMarker = readLatticeSchemaMarker(dataDir) ?? null;
      saveOrchestrationStateToSqlite(db, makeSampleOrchState('Boundary 1b Crash Agent', '2026-12-07T13:02:00.000Z') as any);
      db.markSqliteOnlyFeature(AGENTS_SQLITE_FEATURE);
      db.close();
      fs.writeFileSync(
        agentsCutoverTransitionPath(dataDir),
        `${JSON.stringify({
          version: 1,
          cutoverId: 'crash-before-fence-uuid-1',
          state: 'fencing',
          cutoverAt: '2026-12-07T13:02:00.000Z',
          snapshotDir: snapDir,
          hadPreCutoverFile: true,
          preCutoverStateSha256: stateShaBefore,
          priorSchemaMarker: priorMarker,
          priorUserVersion: 4,
        }, null, 2)}\n`,
        'utf8',
      );

      const recoveredOff = new OrchestrationStore(dataDir);
      expect(recoveredOff.readOnly).toBe(false);
      expect(recoveredOff.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
      expect(sha256File(stateFile)).toBe(stateShaBefore);
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(5);
      expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).not.toContain('agents_sqlite');
      expect(rollbackCompat(readSchemaStates(dataDir), target7918636f).ok).toBe(true);

      const secondOff = new OrchestrationStore(dataDir);
      expect(secondOff.readOnly).toBe(false);
      expect(secondOff.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
    }

    // Boundary 2: Crash AFTER fence write / BEFORE DB commit -> OFF startup recovers cleanly to writable legacy-json,
    // restores minReader: 5 & user_version: 4 (accepted by 7918636f), clears journal, idempotent on second startup!
    {
      const { dataDir, stateFile } = seedRobinV5Folder('lattice-p2-b2-after-fence-');
      const stateShaBefore = sha256File(stateFile);
      const db = LatticeDb.open(dataDir);
      saveOrchestrationStateToSqlite(db, makeSampleOrchState('Boundary 2 Agent', '2026-12-07T13:05:00.000Z') as any);
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          db,
          onAfterFenceBeforeDbCommit: () => {
            throw new Error('Simulated SIGKILL after fence before DB commit');
          },
        } as any),
      ).toThrow(/Simulated SIGKILL/);
      // Right after crash: state.json is fenced, journal exists, minReader is 6!
      expect(sha256File(stateFile)).not.toBe(stateShaBefore);
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(true);
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(6);
      db.close();

      // OFF startup recovers cleanly to writable legacy-json AND restores minReader: 5 + user_version: 4!
      const recoveredOff = new OrchestrationStore(dataDir);
      expect(recoveredOff.readOnly).toBe(false);
      expect(recoveredOff.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
      expect(sha256File(stateFile)).toBe(stateShaBefore);
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(5);
      expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).not.toContain('agents_sqlite');
      expect(rollbackCompat(readSchemaStates(dataDir), target7918636f).ok).toBe(true);

      const checkDb = LatticeDb.open(dataDir);
      expect(Number((checkDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      checkDb.close();

      // Idempotent on second startup!
      const secondOff = new OrchestrationStore(dataDir);
      expect(secondOff.readOnly).toBe(false);
      expect(secondOff.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
      expect(sha256File(stateFile)).toBe(stateShaBefore);
    }

    // Boundary 2b (coexistence): When rooms_sqlite IS active, undoing an interrupted agents cutover restores state.json
    // and removes agents_sqlite, while NEVER lowering minReader: 6 or user_version: 6!
    {
      const { dataDir, stateFile } = seedRobinV5Folder('lattice-p2-b2-rooms-coexist-', true);
      const stateShaBefore = sha256File(stateFile);
      const db = LatticeDb.open(dataDir);
      saveOrchestrationStateToSqlite(db, makeSampleOrchState('Coexist Agent', '2026-12-07T13:06:00.000Z') as any);
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          db,
          onAfterFenceBeforeDbCommit: () => {
            throw new Error('Simulated crash with rooms_sqlite active');
          },
        } as any),
      ).toThrow(/Simulated crash/);
      db.close();

      const recoveredOff = new OrchestrationStore(dataDir);
      expect(recoveredOff.readOnly).toBe(false);
      expect(recoveredOff.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
      expect(sha256File(stateFile)).toBe(stateShaBefore);
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(6);
      expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).toContain('rooms_sqlite');
      expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).not.toContain('agents_sqlite');
    }

    // Boundary 3: Crash AFTER DB commit / BEFORE authority file & journal removal ->
    // (a) ON startup completes recovery, syncs authority file, removes journal, opens writable SQLite with committed work intact!
    // (b) OFF startup completes recovery, syncs authority file, removes journal, enters normal refused-rollback with working Export!
    for (const mode of ['on', 'off'] as const) {
      const { dataDir } = seedRobinV5Folder(`lattice-p2-b3-${mode}-`);
      const db = LatticeDb.open(dataDir);
      const committedState = makeSampleOrchState(`Committed ${mode.toUpperCase()} Agent`, '2026-12-07T13:10:00.000Z');
      saveOrchestrationStateToSqlite(db, committedState as any);
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          db,
          onAfterDbCommitBeforeJournalRemove: () => {
            throw new Error('Simulated crash after DB commit before authority file & journal removal');
          },
        } as any),
      ).toThrow(/Simulated crash after DB commit/);
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(true);
      expect(readAgentsAuthorityMarker(dataDir)).toBeUndefined();
      db.close();

      if (mode === 'on') {
        const onStore = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
        expect(onStore.readOnly).toBe(false);
        expect(onStore.getAuthoritySummary().authoritativeStore).toBe('sqlite');
        expect(onStore.state.managed.sessions.some((s) => s.title === 'Committed ON Agent')).toBe(true);
        expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
        expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);

        // Idempotent on second ON startup!
        const onStore2 = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
        expect(onStore2.readOnly).toBe(false);
        expect(onStore2.state.managed.sessions.some((s) => s.title === 'Committed ON Agent')).toBe(true);
      } else {
        const offStore = new OrchestrationStore(dataDir);
        expect(offStore.readOnly).toBe(true);
        expect(offStore.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
        expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
        expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);

        // Working Export restores writable legacy-json with committed work intact!
        const exported = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
        expect(exported.verifiedOnDisk).toBe(true);
        expect(exported.authorityCleared).toBe(true);
        const afterExport = new OrchestrationStore(dataDir);
        expect(afterExport.readOnly).toBe(false);
        expect(afterExport.state.managed.sessions.some((s) => s.title === 'Committed OFF Agent')).toBe(true);
      }
    }

    // Boundary 4: Ambiguous / tampered snapshot with lingering transition journal -> fails closed readOnly, journal retained!
    {
      const { dataDir } = seedRobinV5Folder('lattice-p2-b4-ambiguous-');
      const db = LatticeDb.open(dataDir);
      saveOrchestrationStateToSqlite(db, makeSampleOrchState('Ambiguous Agent', '2026-12-07T13:15:00.000Z') as any);
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          db,
          onAfterFenceBeforeDbCommit: () => {
            throw new Error('Crash after fence for tampered snapshot test');
          },
        } as any),
      ).toThrow();
      db.close();

      // Tamper with the pre-cutover snapshot copy so SHA-256 verification fails!
      const transition = JSON.parse(fs.readFileSync(agentsCutoverTransitionPath(dataDir), 'utf8')) as { snapshotDir: string };
      fs.writeFileSync(path.join(transition.snapshotDir, 'orchestration', 'state.json'), '{"tampered":true}\n', 'utf8');

      const offRefused = new OrchestrationStore(dataDir);
      expect(offRefused.readOnly).toBe(true);
      expect(offRefused.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(true);

      const onRefused = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(onRefused.readOnly).toBe(true);
      expect(onRefused.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(true);
    }
  });

  it('BA-R4-1: pre-persists expected fencedStateSha256 in state: fencing journal, recovers exact matching fence cleanly across ON/OFF startup, and refuses altered or unhashed fences fail-closed', () => {
    const target7918636f = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };
    const seedV5Folder = (prefix: string, seedStateFile = true) => {
      const dataDir = makeTempDir(prefix);
      const stateFile = path.join(dataDir, 'orchestration', 'state.json');
      if (seedStateFile) {
        seedLegacyDataFiles(dataDir);
      }
      const ts = '2026-12-06T09:00:00.000Z';
      const db = LatticeDb.open(dataDir);
      db.rawDb.prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('sqlite_only_features', ?)").run(
        JSON.stringify(['orchestration_v2', 'worktree_pool']),
      );
      db.close();
      writeLatticeSchemaMarker(dataDir, {
        store: 'lattice',
        version: 5,
        minReader: 5,
        ignoredByOlder: false,
        writtenAt: ts,
        sqliteOnlyFeatures: ['orchestration_v2', 'worktree_pool'],
      });
      return { dataDir, stateFile };
    };

    const makeSampleOrchState = (title: string, stamp: string) => ({
      schemaVersion: ORCH_SCHEMA,
      bootCount: 3,
      managed: {
        version: 1 as const,
        nextSeq: 1,
        sessions: [{
          id: 'dddddddddddddddddddddddddddddddd',
          key: 'managed:claude:dddddddddddddddddddddddddddddddd',
          version: 1 as const,
          provider: 'claude' as const,
          title,
          cwd: 'C:\\Temp\\bar4-1-proj',
          createdBy: 'user' as const,
          kind: 'managed' as const,
          binding: { executor: 'owned-process' as const, writer: 'os' as const },
          config: { model: 'claude-sonnet-4-6', policy: 'review' as const, trustRuntime: true },
          configVersion: 1,
          connection: 'disconnected' as const,
          execution: 'idle' as const,
          outcome: 'unreviewed' as const,
          createdAt: stamp,
          updatedAt: stamp,
        }],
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
      relationsRev: 1,
      updatedAt: stamp,
    });

    // Case 1: Exact matching fence at state: 'fencing' crash boundary (after fence write, before advancing journal to 'fenced').
    // Verify BOTH direct/OFF and ON startup paths recover cleanly, restore compatibility boundary (minReader: 5, user_version: 4),
    // remove agents-cutover-transition.json, and are idempotent (outcome: 'none') on second run.
    for (const mode of ['off', 'on'] as const) {
      const { dataDir, stateFile } = seedV5Folder(`lattice-bar4-1-c1-${mode}-`, true);
      const stateShaBefore = sha256File(stateFile);
      const db = LatticeDb.open(dataDir);
      saveOrchestrationStateToSqlite(db, makeSampleOrchState(`BA-R4-1 Case 1 ${mode.toUpperCase()}`, '2026-12-08T00:05:00.000Z') as any);
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          db,
          onAfterFenceWriteBeforeFencedJournal: () => {
            throw new Error('Simulated crash after fence write before fencing->fenced journal update');
          },
        }),
      ).toThrow(/Simulated crash after fence write/);
      db.close();

      // Right after crash: journal is still state: 'fencing' AND already records exact fencedStateSha256 matching disk bytes!
      const transitionInfo = readAgentsCutoverTransition(dataDir);
      expect(transitionInfo.present).toBe(true);
      expect(transitionInfo.record?.state).toBe('fencing');
      expect(transitionInfo.record?.fencedStateSha256).toBe(sha256File(stateFile));
      expect(sha256File(stateFile)).not.toBe(stateShaBefore);
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(6);

      if (mode === 'off') {
        const offStore = new OrchestrationStore(dataDir);
        expect(offStore.readOnly).toBe(false);
        expect(offStore.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
        expect(sha256File(stateFile)).toBe(stateShaBefore);
        expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
        expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(5);
        expect(readLatticeSchemaMarker(dataDir)?.sqliteOnlyFeatures).not.toContain('agents_sqlite');
        expect(rollbackCompat(readSchemaStates(dataDir), target7918636f).ok).toBe(true);

        const checkDb = LatticeDb.open(dataDir);
        expect(Number((checkDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
        expect(recoverInterruptedAgentsCutover(dataDir, checkDb)).toEqual({ outcome: 'none' });
        checkDb.close();

        const secondOff = new OrchestrationStore(dataDir);
        expect(secondOff.readOnly).toBe(false);
        expect(secondOff.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
        expect(sha256File(stateFile)).toBe(stateShaBefore);
      } else {
        const onStore = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
        expect(onStore.readOnly).toBe(false);
        expect(onStore.getAuthoritySummary().authoritativeStore).toBe('sqlite');
        expect(onStore.recovery.some((line) => line.includes('Undid uncommitted interrupted agents SQLite cutover') && line.includes('minReader 5'))).toBe(true);
        expect(onStore.state.bootCount).toBe(2);
        expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
        expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);

        const checkDb = LatticeDb.open(dataDir);
        expect(recoverInterruptedAgentsCutover(dataDir, checkDb)).toEqual({ outcome: 'none' });
        checkDb.close();

        const secondOn = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
        expect(secondOn.readOnly).toBe(false);
        expect(secondOn.getAuthoritySummary().authoritativeStore).toBe('sqlite');
        expect(secondOn.state.bootCount).toBe(2);
      }
    }

    // Case 2: Altered parseable fence retaining the same cutoverId at state: 'fencing' crash boundary (pre-cutover file existed) ->
    // direct recovery refuses, BOTH ON & OFF startups fail closed read-only, altered state.json & journal stay byte-for-byte intact!
    {
      const { dataDir, stateFile } = seedV5Folder('lattice-bar4-1-c2-altered-', true);
      const db = LatticeDb.open(dataDir);
      saveOrchestrationStateToSqlite(db, makeSampleOrchState('BA-R4-1 Case 2', '2026-12-08T00:10:00.000Z') as any);
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          db,
          onAfterFenceWriteBeforeFencedJournal: () => {
            throw new Error('Crash after fence write before fencing->fenced journal update');
          },
        }),
      ).toThrow(/Crash after fence write/);

      const transitionInfo = readAgentsCutoverTransition(dataDir);
      expect(transitionInfo.record?.state).toBe('fencing');
      expect(transitionInfo.record?.fencedStateSha256).toBe(sha256File(stateFile));
      const journalBytesBefore = fs.readFileSync(agentsCutoverTransitionPath(dataDir));

      const parsedFence = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
      const alteredFence = {
        ...parsedFence,
        bootCount: 999,
        handEditedNote: 'altered-same-cutover-id',
      };
      const alteredBytes = Buffer.from(`${JSON.stringify(alteredFence, null, 2)}\n`, 'utf8');
      fs.writeFileSync(stateFile, alteredBytes);

      const directRes = recoverInterruptedAgentsCutover(dataDir, db);
      expect(directRes.outcome).toBe('refused');
      expect(fs.readFileSync(stateFile).equals(alteredBytes)).toBe(true);
      expect(fs.readFileSync(agentsCutoverTransitionPath(dataDir)).equals(journalBytesBefore)).toBe(true);
      db.close();

      const offRefused = new OrchestrationStore(dataDir);
      expect(offRefused.readOnly).toBe(true);
      expect(offRefused.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(fs.readFileSync(stateFile).equals(alteredBytes)).toBe(true);
      expect(fs.readFileSync(agentsCutoverTransitionPath(dataDir)).equals(journalBytesBefore)).toBe(true);

      const onRefused = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(onRefused.readOnly).toBe(true);
      expect(onRefused.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(fs.readFileSync(stateFile).equals(alteredBytes)).toBe(true);
      expect(fs.readFileSync(agentsCutoverTransitionPath(dataDir)).equals(journalBytesBefore)).toBe(true);
    }

    // Case 3: Altered parseable fence retaining the same cutoverId at state: 'fencing' crash boundary on a fresh folder (hadPreCutoverFile: false) ->
    // refuses fail-closed rather than deleting state.json, preserving altered bytes & journal intact!
    {
      const { dataDir, stateFile } = seedV5Folder('lattice-bar4-1-c3-fresh-altered-', false);
      expect(fs.existsSync(stateFile)).toBe(false);
      const db = LatticeDb.open(dataDir);
      saveOrchestrationStateToSqlite(db, makeSampleOrchState('BA-R4-1 Case 3', '2026-12-08T00:15:00.000Z') as any);
      expect(() =>
        executeAgentsSqliteCutover(dataDir, {
          db,
          onAfterFenceWriteBeforeFencedJournal: () => {
            throw new Error('Crash after fresh fence write before fencing->fenced journal update');
          },
        }),
      ).toThrow(/Crash after fresh fence write/);

      const transitionInfo = readAgentsCutoverTransition(dataDir);
      expect(transitionInfo.record?.state).toBe('fencing');
      expect(transitionInfo.record?.hadPreCutoverFile).toBe(false);
      expect(transitionInfo.record?.fencedStateSha256).toBe(sha256File(stateFile));
      const journalBytesBefore = fs.readFileSync(agentsCutoverTransitionPath(dataDir));

      const parsedFence = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
      const alteredFence = {
        ...parsedFence,
        bootCount: 777,
        handEditedNote: 'fresh-folder-altered-fence',
      };
      const alteredBytes = Buffer.from(`${JSON.stringify(alteredFence, null, 2)}\n`, 'utf8');
      fs.writeFileSync(stateFile, alteredBytes);

      const directRes = recoverInterruptedAgentsCutover(dataDir, db);
      expect(directRes.outcome).toBe('refused');
      expect(fs.existsSync(stateFile)).toBe(true);
      expect(fs.readFileSync(stateFile).equals(alteredBytes)).toBe(true);
      expect(fs.readFileSync(agentsCutoverTransitionPath(dataDir)).equals(journalBytesBefore)).toBe(true);
      db.close();

      const offRefused = new OrchestrationStore(dataDir);
      expect(offRefused.readOnly).toBe(true);
      expect(offRefused.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(fs.existsSync(stateFile)).toBe(true);
      expect(fs.readFileSync(stateFile).equals(alteredBytes)).toBe(true);
      expect(fs.readFileSync(agentsCutoverTransitionPath(dataDir)).equals(journalBytesBefore)).toBe(true);

      const onRefused = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(onRefused.readOnly).toBe(true);
      expect(onRefused.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
      expect(fs.existsSync(stateFile)).toBe(true);
      expect(fs.readFileSync(stateFile).equals(alteredBytes)).toBe(true);
      expect(fs.readFileSync(agentsCutoverTransitionPath(dataDir)).equals(journalBytesBefore)).toBe(true);
    }

    // Case 4: Legacy/malformed state: 'fencing' journal missing fencedStateSha256:
    // (4a) With fenced state.json retaining same cutoverId -> refuses fail-closed, leaving state.json & journal untouched.
    {
      const { dataDir, stateFile } = seedV5Folder('lattice-bar4-1-c4a-legacy-fenced-', true);
      const stateShaBefore = sha256File(stateFile);
      const snapDir = path.join(dataDir, 'lattice', 'cutover-snapshots', 'agents-cutover-bar4-1-c4a');
      fs.mkdirSync(path.join(snapDir, 'orchestration'), { recursive: true });
      fs.copyFileSync(stateFile, path.join(snapDir, 'orchestration', 'state.json'));

      const db = LatticeDb.open(dataDir);
      const priorMarker = readLatticeSchemaMarker(dataDir) ?? null;
      db.markSqliteOnlyFeature(AGENTS_SQLITE_FEATURE);

      const cutoverId = 'bar4-1-legacy-missing-hash-uuid';
      const cutoverAt = '2026-12-08T00:20:00.000Z';
      writeAgentsCutoverTransition(dataDir, {
        version: 1,
        cutoverId,
        state: 'fencing',
        cutoverAt,
        snapshotDir: snapDir,
        hadPreCutoverFile: true,
        preCutoverStateSha256: stateShaBefore,
        priorSchemaMarker: priorMarker,
        priorUserVersion: 4,
      });
      const journalBytesBefore = fs.readFileSync(agentsCutoverTransitionPath(dataDir));

      const alteredFence = {
        ...JSON.parse(fs.readFileSync(stateFile, 'utf8')),
        schemaVersion: ORCH_SCHEMA + 1,
        bootCount: 999,
        handEditedMarker: 'altered-after-fencing-crash',
        agentsCutover: {
          authoritativeStore: 'sqlite',
          cutoverId,
          cutoverAt,
          cutoverSnapshotPath: snapDir,
        },
      };
      const alteredBytes = Buffer.from(`${JSON.stringify(alteredFence, null, 2)}\n`, 'utf8');
      fs.writeFileSync(stateFile, alteredBytes);

      const res = recoverInterruptedAgentsCutover(dataDir, db);
      expect(res.outcome).toBe('refused');
      expect(fs.readFileSync(stateFile).equals(alteredBytes)).toBe(true);
      expect(fs.readFileSync(agentsCutoverTransitionPath(dataDir)).equals(journalBytesBefore)).toBe(true);
      db.close();

      const offRefused = new OrchestrationStore(dataDir);
      expect(offRefused.readOnly).toBe(true);
      expect(fs.readFileSync(stateFile).equals(alteredBytes)).toBe(true);
      expect(fs.readFileSync(agentsCutoverTransitionPath(dataDir)).equals(journalBytesBefore)).toBe(true);

      const onRefused = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(onRefused.readOnly).toBe(true);
      expect(fs.readFileSync(stateFile).equals(alteredBytes)).toBe(true);
      expect(fs.readFileSync(agentsCutoverTransitionPath(dataDir)).equals(journalBytesBefore)).toBe(true);
    }

    // (4b) Legacy/malformed state: 'fencing' journal missing fencedStateSha256 with unchanged preCutoverStateSha256 file -> recovers cleanly.
    {
      const { dataDir, stateFile } = seedV5Folder('lattice-bar4-1-c4b-legacy-unchanged-', true);
      const stateShaBefore = sha256File(stateFile);
      const snapDir = path.join(dataDir, 'lattice', 'cutover-snapshots', 'agents-cutover-bar4-1-c4b');
      fs.mkdirSync(path.join(snapDir, 'orchestration'), { recursive: true });
      fs.copyFileSync(stateFile, path.join(snapDir, 'orchestration', 'state.json'));

      const db = LatticeDb.open(dataDir);
      openDbs.push(db);
      const priorMarker = readLatticeSchemaMarker(dataDir) ?? null;
      db.markSqliteOnlyFeature(AGENTS_SQLITE_FEATURE);

      writeAgentsCutoverTransition(dataDir, {
        version: 1,
        cutoverId: 'bar4-1-legacy-unchanged-uuid',
        state: 'fencing',
        cutoverAt: '2026-12-08T00:25:00.000Z',
        snapshotDir: snapDir,
        hadPreCutoverFile: true,
        preCutoverStateSha256: stateShaBefore,
        priorSchemaMarker: priorMarker,
        priorUserVersion: 4,
      });

      const res = recoverInterruptedAgentsCutover(dataDir, db);
      expect(res.outcome).toBe('undone');
      expect(sha256File(stateFile)).toBe(stateShaBefore);
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(5);
      expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      expect(recoverInterruptedAgentsCutover(dataDir, db)).toEqual({ outcome: 'none' });
      db.close();
    }

    // (4c) Legacy/malformed state: 'fencing' journal missing fencedStateSha256 with fresh absent file (!hadPreCutoverFile && !stateFence.exists) -> recovers cleanly.
    {
      const { dataDir, stateFile } = seedV5Folder('lattice-bar4-1-c4c-legacy-absent-', false);
      expect(fs.existsSync(stateFile)).toBe(false);
      const snapDir = path.join(dataDir, 'lattice', 'cutover-snapshots', 'agents-cutover-bar4-1-c4c');
      fs.mkdirSync(snapDir, { recursive: true });

      const db = LatticeDb.open(dataDir);
      openDbs.push(db);
      const priorMarker = readLatticeSchemaMarker(dataDir) ?? null;
      db.markSqliteOnlyFeature(AGENTS_SQLITE_FEATURE);

      writeAgentsCutoverTransition(dataDir, {
        version: 1,
        cutoverId: 'bar4-1-legacy-absent-uuid',
        state: 'fencing',
        cutoverAt: '2026-12-08T00:30:00.000Z',
        snapshotDir: snapDir,
        hadPreCutoverFile: false,
        priorSchemaMarker: priorMarker,
        priorUserVersion: 4,
      });

      const res = recoverInterruptedAgentsCutover(dataDir, db);
      expect(res.outcome).toBe('undone');
      expect(fs.existsSync(stateFile)).toBe(false);
      expect(fs.existsSync(agentsCutoverTransitionPath(dataDir))).toBe(false);
      expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(5);
      expect(Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
      expect(recoverInterruptedAgentsCutover(dataDir, db)).toEqual({ outcome: 'none' });
      db.close();
    }
  });
});

describe('BB-6: scripts/export-agents-json.mjs CLI subprocess v6/v7 parity, v8 refusal, and tamper/malformed-state guards', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const cliScript = path.join(repoRoot, 'scripts', 'export-agents-json.mjs');

  const seedAuthoritativeFolder = (prefix: string, mode: 'v6' | 'v7') => {
    const dataDir = makeTempDir(prefix);
    const { stateFile } = seedLegacyDataFiles(dataDir);
    const ts = '2026-12-08T02:00:00.000Z';
    const db = LatticeDb.open(dataDir);
    const registry = new AgentRegistry(db);
    const agent = registry.createAgent({
      handle: `bb6-${mode}-agent`,
      displayName: `BB6 ${mode.toUpperCase()} Agent`,
      hue: 195,
      persona: `Verifies CLI export parity on authoritative ${mode} folder.`,
      roleDefaults: { role: 'edit', policy: 'workspace', network: 'off' },
      trustTier: 'standard',
      preferredProvider: 'claude',
    });
    saveOrchestrationStateToSqlite(db, {
      schemaVersion: ORCH_SCHEMA,
      bootCount: 5,
      managed: {
        version: 1,
        nextSeq: 1,
        sessions: [
          {
            id: 'dddddddddddddddddddddddddddddddd',
            key: 'managed:claude:dddddddddddddddddddddddddddddddd',
            version: 1,
            provider: 'claude',
            title: `BB6 ${mode.toUpperCase()} Agent`,
            cwd: 'C:\\Temp\\bb6-cli',
            agentId: agent.id,
            createdBy: 'user',
            kind: 'managed',
            binding: { executor: 'owned-process', writer: 'os' },
            config: { model: 'claude-sonnet-4-6', policy: 'workspace', trustRuntime: true },
            configVersion: 1,
            connection: 'disconnected',
            execution: 'idle',
            outcome: 'unreviewed',
            createdAt: ts,
            updatedAt: ts,
          },
        ],
        actions: [],
        events: [],
        requests: [],
      },
      dispatches: [],
      roles: [{ projectId: 'proj_bb6', role: 'Lead', agentKey: 'managed:claude:dddddddddddddddddddddddddddddddd', updatedAt: ts }],
      attentionMarks: {},
      usage: {},
      associations: [],
      links: [],
      relationsRev: 2,
      updatedAt: ts,
    } as any);
    // Keep a peer feature active (`rooms_sqlite`) alongside `agents_sqlite` to prove CLI export never loses peer features.
    db.markSqliteOnlyFeature('rooms_sqlite');
    executeAgentsSqliteCutover(dataDir, { db, now: () => new Date(ts) });
    if (mode === 'v7') {
      db.applyOptionalMigration(7, { feature: 'revision_annotation_provenance' });
      db.transaction((raw) => {
        raw.prepare(
          `INSERT INTO diff_annotations(
            id, project_id, repository_key, revision_ref, file_path, side, start_line, end_line,
            body, author_kind, author_id, status, created_at, updated_at,
            origin_revision_ref, origin_start_line, origin_end_line, reanchored_from_ref, reanchored_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          'ann_bb6_v7',
          'proj_bb6',
          'repo_bb6',
          'rev_2',
          'src/bb6.ts',
          'after',
          10,
          12,
          'Committed v7 provenance note',
          'human',
          'owner',
          'open',
          ts,
          ts,
          'rev_1',
          5,
          7,
          'rev_1',
          ts,
        );
      });
    }
    db.close();
    return { dataDir, stateFile, ts };
  };

  it('R-2 accepts a Windows case variant and reopens through the application', () => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-case-', 'v7');
    const mixed = path.join(path.dirname(stateFile), 'State.json');
    const result = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback', '--out', mixed], { encoding: 'utf8', timeout: 30_000 });
    if (process.platform !== 'win32') {
      expect(result.status).not.toBe(0);
      expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readdirSync(path.dirname(stateFile)).some(n => n.startsWith('state.json.pre-export-'))).toBe(true);
    expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(false);
    const store = new OrchestrationStore(dataDir);
    expect.soft(store.readOnlyReason).toBeFalsy();
    expect.soft(store.state.managed.sessions).toHaveLength(1);
  });

  it('R-3 offers the committed JSON after a conflicting write and preserves both sets of bytes', () => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-new-writer-', 'v7');
    const journal = path.join(dataDir, 'lattice', 'agents-rollback-transition.json');
    const fence = sha256File(stateFile);
    expect(() => exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true,
      onRollbackBoundary: phase => { if (phase === 'marker') throw new Error('stand-in exit'); },
    })).toThrow('stand-in exit');
    const committed = sha256File(stateFile);
    const other = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    other.bootCount += 1;
    fs.writeFileSync(stateFile, JSON.stringify(other));
    const divergent = sha256File(stateFile);
    const stopped = new OrchestrationStore(dataDir);
    expect(stopped.readOnly).toBe(true);
    expect(sha256File(stateFile)).toBe(divergent);
    expect(fs.existsSync(journal)).toBe(true);
    const recovery = path.join(dataDir, 'lattice', 'agents-rollback-' + committed + '.json');
    expect(stopped.readOnlyReason).toContain(recovery);
    expect(stopped.readOnlyReason).not.toMatch(/restore .*\.bak/);
    const old = fs.readdirSync(path.dirname(stateFile)).find(name => name.includes('.pre-export-'))!;
    expect(sha256File(path.join(path.dirname(stateFile), old))).toBe(fence);
    expect(sha256File(recovery)).toBe(committed);
    fs.renameSync(stateFile, stateFile + '.preserved');
    fs.copyFileSync(recovery, stateFile);
    const opened = new OrchestrationStore(dataDir);
    expect(opened.readOnlyReason).toBeFalsy();
    expect(opened.state.managed.sessions).toHaveLength(1);
    expect(sha256File(stateFile + '.preserved')).toBe(divergent);
    expect(sha256File(stateFile)).toBe(committed);
    expect(fs.existsSync(journal)).toBe(false);
    expect(fs.existsSync(recovery)).toBe(false);
  });

  it('R-2 diagnostic export cannot replace another data folder’s live store', () => {
    const { dataDir } = seedAuthoritativeFolder('la-a-', 'v7');
    const { stateFile } = seedAuthoritativeFolder('la-b-', 'v7');
    const before = sha256File(stateFile);
    expect.soft(() => exportSqliteAgentsToJson(dataDir, { outputPath: stateFile })).toThrow();
    const result = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--out', stateFile], { encoding: 'utf8', timeout: 30_000 });
    expect.soft(result.status).not.toBe(0);
    expect(sha256File(stateFile)).toBe(before);
  });

  it.runIf(process.platform === 'win32')('R-2 recovers existing Windows journals without allowing backup paths', () => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-old-case-', 'v7');
    const journal = path.join(dataDir, 'lattice', 'agents-rollback-transition.json');
    expect(() => exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true,
      onRollbackBoundary: p => { if (p === 'marker') throw new Error('stand-in exit'); },
    })).toThrow('stand-in exit');
    const digest = sha256File(stateFile);
    const intent = JSON.parse(fs.readFileSync(journal, 'utf8'));
    const backup = intent.backup.replace(/^state/, 'State');
    fs.writeFileSync(journal, JSON.stringify({ ...intent, backup: '../' + backup }));
    expect(new OrchestrationStore(dataDir).readOnlyReason).toMatch(/invalid rollback journal/i);
    fs.writeFileSync(journal, JSON.stringify({ ...intent, backup }));
    const recovered = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
    expect(recovered.sha256).toBe(digest);
    expect(fs.existsSync(journal)).toBe(false);
    expect(new OrchestrationStore(dataDir).readOnlyReason).toBeFalsy();
  });

  it.each(['missing', 'different'])('R-3 never recommends a %s recovery copy after commit', evidence => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-conflict-', 'v7');
    expect(() => exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true,
      onRollbackBoundary: p => { if (p === 'database') throw new Error('stand-in exit'); },
    })).toThrow('stand-in exit');
    const committed = sha256File(stateFile);
    const copy = path.join(dataDir, 'lattice', 'agents-rollback-' + committed + '.json');
    const exact = fs.readFileSync(stateFile);
    if (evidence === 'missing') fs.renameSync(copy, copy + '.saved');
    else fs.appendFileSync(copy, ' ');
    fs.appendFileSync(stateFile, '\n');
    const changed = sha256File(stateFile);
    const store = new OrchestrationStore(dataDir);
    expect(store.readOnlyReason).toContain('SHA-256 ' + committed);
    expect(store.readOnlyReason).not.toContain(copy);
    expect(sha256File(stateFile)).toBe(changed);
    expect(fs.existsSync(path.join(dataDir, 'lattice', 'agents-rollback-transition.json'))).toBe(true);
    fs.renameSync(stateFile, stateFile + '.newer');
    fs.writeFileSync(stateFile, exact, { flag: 'wx' });
    expect(new OrchestrationStore(dataDir).readOnlyReason).toBeFalsy();
    expect(sha256File(stateFile)).toBe(committed);
    expect(sha256File(stateFile + '.newer')).toBe(changed);
    if (evidence === 'different') expect(fs.readFileSync(copy)).toEqual(Buffer.concat([exact, Buffer.from(' ')]));
  });

  it.each(['target', 'database', 'missing-target'])('Packet E-3 survives a second interruption during recovery after %s', phase => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-second-', 'v7');
    const journal = path.join(dataDir, 'lattice', 'agents-rollback-transition.json');
    const before = sha256File(stateFile);
    if (phase === 'missing-target') fs.renameSync(stateFile, stateFile + '.stand-in-only');
    const first = phase === 'missing-target' ? 'target' : phase;
    expect(() => exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true, onRollbackBoundary: p => {
      if (p === first) throw new Error('stand-in first exit');
    } })).toThrow('stand-in first exit');
    const staged = sha256File(stateFile);
    expect(staged).not.toBe(before);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import path from 'node:path';
      import { exportAgentsFromSqliteCli } from './scripts/export-agents-json.mjs';
      const original = fs.unlinkSync;
      fs.unlinkSync = f => { if (path.resolve(f) === path.resolve(process.argv[2])) process.exit(76); return original(f); };
      exportAgentsFromSqliteCli({ dataDir: process.argv[1], liveRollback: true });
    `, dataDir, journal], { encoding: 'utf8', timeout: 30_000 });
    expect(child.status, child.stderr).toBe(76);
    expect(fs.existsSync(journal)).toBe(true);
    if (phase === 'target') expect(sha256File(stateFile)).toBe(before);
    if (phase === 'missing-target') {
      expect(fs.existsSync(stateFile)).toBe(false);
      expect(sha256File(stateFile + '.interrupted-' + staged)).toBe(staged);
    }
    if (phase === 'database') {
      expect(sha256File(stateFile)).toBe(staged);
      expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(false);
    }
    const retry = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
    expect(retry.authorityCleared).toBe(true);
    expect(retry.legacySessionsCount).toBe(1);
    expect(fs.existsSync(journal)).toBe(false);
    const final = sha256File(stateFile);
    if (phase === 'database') expect(final).toBe(staged);
    expect(() => exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true })).toThrow();
    expect(sha256File(stateFile)).toBe(final);
    expect(new OrchestrationStore(dataDir).state.managed.sessions).toHaveLength(1);
  }, 45_000);

  it('Packet E-2 bare CLI is a diagnostic and a live output path alone confers no authority', () => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-diag-', 'v7');
    const before = sha256File(stateFile);
    const cli = (...args: string[]) => spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, ...args], { encoding: 'utf8', timeout: 30_000 });
    const diag = cli();
    expect(diag.status, diag.stderr).toBe(0);
    expect.soft(sha256File(stateFile)).toBe(before);
    expect.soft(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);
    expect.soft(fs.existsSync(path.join(dataDir, 'lattice', 'agents-export.json'))).toBe(true);
    expect(cli('--out', stateFile).status).not.toBe(0);
    expect(cli('--live-rollback', '--out').status).not.toBe(0);
    for (const file of ['agents-sqlite-authority.json', 'agents-rollback-transition.json', 'schema.json', 'lattice.sqlite']) {
      const outputPath = path.join(dataDir, 'lattice', file);
      expect(cli('--out', outputPath).status).not.toBe(0);
      expect(() => exportSqliteAgentsToJson(dataDir, { outputPath })).toThrow();
    }
    expect(() => exportSqliteAgentsToJson(dataDir, { outputPath: stateFile })).toThrow();
    expect(sha256File(stateFile)).toBe(before);
  });

  it('Packet E-5 rejects a structurally incomplete authority marker through both implementations', () => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-incomplete-', 'v7');
    const marker = path.join(dataDir, 'lattice', 'agents-sqlite-authority.json');
    const prior = JSON.parse(fs.readFileSync(marker, 'utf8'));
    delete prior.agentsExportSha256;
    fs.writeFileSync(marker, JSON.stringify(prior));
    const before = sha256File(stateFile);
    expect(() => exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true })).toThrow(/unreadable/);
    const cli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback'], { encoding: 'utf8', timeout: 30_000 });
    expect.soft(cli.status).not.toBe(0);
    expect(sha256File(stateFile)).toBe(before);
  });

  it.each(['retry', 'startup'])('Packet E-3 survives process exit just after CLI state replacement (%s)', recovery => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-halfway-', 'v7');
    const before = sha256File(stateFile);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { exportAgentsFromSqliteCli } from './scripts/export-agents-json.mjs';
      exportAgentsFromSqliteCli({ dataDir: process.argv[1], liveRollback: true, onAfterTargetWrite: () => process.exit(75) });
    `, dataDir], { encoding: 'utf8', timeout: 30_000 });
    expect(child.status, child.stderr).toBe(75);
    expect(sha256File(stateFile)).not.toBe(before);
    expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);
    if (recovery === 'startup') {
      const store = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled: true });
      expect(store.readOnlyReason).toBeFalsy();
      expect(store.state.managed.sessions.map(s => s.id)).toEqual(['dddddddddddddddddddddddddddddddd']);
    } else {
      const result = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true });
      expect(result.authorityCleared).toBe(true);
      expect(result.legacySessionsCount).toBe(1);
    }
  });

  it.each(['backup', 'prepared', 'target', 'verified', 'recovery-copy', 'database', 'marker', 'complete'])(
    'Packet E-3 interruption after %s converges through either writer without changing the reader floor', async phase => {
      const cli = await import(cliScript);
      for (const tsFirst of [true, false]) {
        const { dataDir, stateFile } = seedAuthoritativeFolder('la-phases-', 'v7');
        const journal = path.join(dataDir, 'lattice', 'agents-rollback-transition.json');
        const ts = (onRollbackBoundary?: (p: string) => void) =>
          exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true, onRollbackBoundary });
        const js = (onRollbackBoundary?: (p: string) => void) =>
          cli.exportAgentsFromSqliteCli({ dataDir, liveRollback: true, onRollbackBoundary });
        const fault = (p: string) => { if (phase === p) throw new Error('synthetic interruption'); };
        expect(() => (tsFirst ? ts : js)(fault)).toThrow(/synthetic interruption/);
        if (phase !== 'complete') {
          const recovered = (tsFirst ? js : ts)();
          expect(recovered.verifiedOnDisk).toBe(true);
          expect(recovered.authorityCleared).toBe(true);
        }
        expect(fs.existsSync(journal)).toBe(false);
        const marker = readAgentsAuthorityMarker(dataDir)!;
        expect(marker.authoritative).toBe(false);
        expect(marker.exportedJsonSha256).toBe(sha256File(stateFile));
        expect(readLatticeSchemaMarker(dataDir)?.minReader).toBe(7);
        const store = new OrchestrationStore(dataDir);
        expect(store.readOnlyReason).toBeFalsy();
        expect(store.state.managed.sessions).toHaveLength(1);
        const before = sha256File(stateFile);
        expect(() => ts()).toThrow();
        expect(() => js()).toThrow();
        expect(sha256File(stateFile)).toBe(before);
      }
    }, 45_000);

  it.each(['database', 'marker'])('Packet E-3 startup completes the committed rollback after %s', phase => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-publish-', 'v7');
    expect(() => exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true,
      onRollbackBoundary: p => { if (p === phase) throw new Error('synthetic interruption'); },
    })).toThrow(/synthetic interruption/);
    const digest = sha256File(stateFile);
    const store = new OrchestrationStore(dataDir);
    expect(store.readOnlyReason).toBeFalsy();
    expect(store.state.managed.sessions).toHaveLength(1);
    expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(false);
    expect(readAgentsAuthorityMarker(dataDir)?.exportedJsonSha256).toBe(digest);
    expect(fs.existsSync(path.join(dataDir, 'lattice', 'agents-rollback-transition.json'))).toBe(false);
  });

  it.each(['target', 'database'])('Packet E-3 refuses changed bytes after %s without guessing authority', phase => {
    const { dataDir, stateFile } = seedAuthoritativeFolder('la-altered-', 'v7');
    expect(() => exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true,
      onRollbackBoundary: p => { if (p === phase) throw new Error('synthetic interruption'); },
    })).toThrow(/synthetic interruption/);
    const journal = path.join(dataDir, 'lattice', 'agents-rollback-transition.json');
    fs.appendFileSync(stateFile, ' ');
    const digest = sha256File(stateFile);
    for (const agentsSqliteEnabled of [true, false]) {
      const store = new OrchestrationStore(dataDir, undefined, { agentsSqliteEnabled });
      expect(store.readOnlyReason).toMatch(/rollback.*pre-export/i);
      expect(store.state.managed.sessions).toHaveLength(0);
    }
    const result = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback'], { encoding: 'utf8', timeout: 30_000 });
    expect(result.status).not.toBe(0);
    expect(sha256File(stateFile)).toBe(digest);
    expect(fs.existsSync(journal)).toBe(true);
  });

  it('keeps CLI schema version, authority floor, and migration 007 checksum constants in exact parity with server modules', async () => {
    const cliMod = (await import(cliScript)) as {
      LATTICE_SCHEMA_VERSION: number;
      LATTICE_AUTHORITY_MIN_READER: number;
      MIGRATION_007_CHECKSUM: string;
    };
    expect(cliMod.LATTICE_SCHEMA_VERSION).toBe(LATTICE_SCHEMA_VERSION);
    expect(cliMod.LATTICE_AUTHORITY_MIN_READER).toBe(LATTICE_AUTHORITY_MIN_READER);
    expect(cliMod.MIGRATION_007_CHECKSUM).toBe(migrationChecksum(MIGRATION_007_WP5_ANNOTATION_PROVENANCE.sql));
  });

  it('runs real CLI subprocess diagnostics (--out) and --live-rollback cleanly on synthetic authoritative v6 and v7 folders without downgrading v7 or losing peer features', () => {
    const targetReads5 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 5 } } };
    const targetReads6 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 6 } } };
    const targetReads7 = { dataSchemas: { issues: { reads: 1 }, collab: { reads: 1 }, lattice: { reads: 7 } } };

    for (const mode of ['v6', 'v7'] as const) {
      const expectedVer = mode === 'v7' ? 7 : 6;
      const { dataDir, stateFile } = seedAuthoritativeFolder(`lattice-bb6-${mode}-`, mode);
      const stateShaBefore = sha256File(stateFile);
      const markerPath = path.join(dataDir, 'lattice', 'agents-sqlite-authority.json');
      const markerShaBefore = sha256File(markerPath);

      // 1. Read-only diagnostic export via real CLI subprocess -> matches TS export and mutates NOTHING!
      const diagCliOut = path.join(makeTempDir(`lattice-bb6-diag-cli-${mode}-`), 'diag.json');
      const diagTsOut = path.join(makeTempDir(`lattice-bb6-diag-ts-${mode}-`), 'diag.json');
      const diagCli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--out', diagCliOut], {
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(diagCli.status, diagCli.stderr).toBe(0);
      expect(diagCli.stdout).toContain('Exported');
      const diagTs = exportSqliteAgentsToJson(dataDir, { outputPath: diagTsOut });
      const cliDiagParsed = JSON.parse(fs.readFileSync(diagCliOut, 'utf8')) as LegacyStateExportDocument;
      expect(cliDiagParsed.schemaVersion).toBe(ORCH_SCHEMA);
      expect(cliDiagParsed.latticeAgentsExport.counts).toEqual(diagTs.document.counts);
      expect(cliDiagParsed.latticeAgentsExport.agents).toEqual(diagTs.document.agents);
      expect(cliDiagParsed.latticeAgentsExport.sessions).toEqual(diagTs.document.sessions);
      expect(cliDiagParsed.managed.sessions).toEqual(diagTs.legacyState.managed.sessions);
      expect(sha256File(stateFile)).toBe(stateShaBefore);
      expect(sha256File(markerPath)).toBe(markerShaBefore);

      // 2. Reject invalid flag combo (--live-rollback with separate --out path).
      const badCombo = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback', '--out', diagCliOut], {
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(badCombo.status).not.toBe(0);
      expect(sha256File(stateFile)).toBe(stateShaBefore);

      // 3. Real CLI subprocess --live-rollback -> succeeds, backs up fenced state.json, clears agents authority,
      //    and NEVER downgrades v7 provenance DB or loses peer rooms_sqlite!
      const rollbackCli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback'], {
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(rollbackCli.status, rollbackCli.stderr).toBe(0);
      expect(rollbackCli.stdout).toContain('Exported');
      expect(rollbackCli.stdout).toContain('backup:');

      // Legacy OrchestrationStore loads the rolled-back state.json read-write cleanly.
      const rolledStore = new OrchestrationStore(dataDir);
      expect(rolledStore.readOnly, rolledStore.readOnlyReason ?? 'readOnly').toBe(false);
      expect(rolledStore.state.schemaVersion).toBe(ORCH_SCHEMA);
      expect(rolledStore.state.bootCount).toBe(5);
      expect(rolledStore.state.relationsRev).toBe(2);
      expect(rolledStore.state.roles).toHaveLength(1);
      expect(rolledStore.state.managed.sessions.some((s) => s.title === `BB6 ${mode.toUpperCase()} Agent`)).toBe(true);

      // Authority marker cleared cleanly while preserving v6 authority floor.
      const clearedMarker = readAgentsAuthorityMarker(dataDir);
      expect(clearedMarker?.authoritative).toBe(false);
      expect(clearedMarker?.minReaderVersion).toBeGreaterThanOrEqual(LATTICE_AUTHORITY_MIN_READER);

      // SQLite DB & schema.json MUST NOT be downgraded and peer features / v7 provenance remain intact!
      const schemaAfter = readLatticeSchemaMarker(dataDir);
      expect(schemaAfter?.minReader).toBe(expectedVer);
      expect(schemaAfter?.ignoredByOlder).toBe(false);
      expect(schemaAfter?.sqliteOnlyFeatures).toContain('rooms_sqlite');
      if (mode === 'v7') {
        expect(schemaAfter?.sqliteOnlyFeatures).toContain('revision_annotation_provenance');
      }
      expect(rollbackCompat(readSchemaStates(dataDir), targetReads5).ok).toBe(false);
      expect(rollbackCompat(readSchemaStates(dataDir), targetReads6).ok).toBe(mode === 'v6');
      expect(rollbackCompat(readSchemaStates(dataDir), targetReads7).ok).toBe(true);

      const checkDb = LatticeDb.open(dataDir);
      try {
        expect(Number((checkDb.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(expectedVer);
        if (mode === 'v7') {
          const provRow = checkDb.rawDb
            .prepare("SELECT origin_revision_ref, reanchored_from_ref FROM diff_annotations WHERE id = 'ann_bb6_v7'")
            .get() as { origin_revision_ref?: string; reanchored_from_ref?: string } | undefined;
          expect(provRow).toEqual({ origin_revision_ref: 'rev_1', reanchored_from_ref: 'rev_1' });
        }
      } finally {
        checkDb.close();
      }
    }
  });

  it('refuses v8 folders (minReader > 7 and user_version > 7) and tampered/malformed v7 states via CLI subprocess without touching state.json', () => {
    const assertCliRefusesCleanly = (dataDir: string, stateFile: string, expectedPattern: RegExp) => {
      const stateShaBefore = sha256File(stateFile);
      const orchEntriesBefore = fs.readdirSync(path.dirname(stateFile)).sort();
      const cli = spawnSync(process.execPath, [cliScript, '--data-dir', dataDir, '--live-rollback'], {
        encoding: 'utf8',
        timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(cli.status).not.toBe(0);
      expect(`${cli.stdout}\n${cli.stderr}`).toMatch(expectedPattern);
      expect(sha256File(stateFile)).toBe(stateShaBefore);
      expect(fs.readdirSync(path.dirname(stateFile)).sort()).toEqual(orchEntriesBefore);
      expect(readAgentsAuthorityMarker(dataDir)?.authoritative).toBe(true);
    };

    // 1a. v8 refusal via schema.json minReader: 8
    {
      const { dataDir, stateFile } = seedAuthoritativeFolder('lattice-bb6-v8-marker-', 'v7');
      const cur = readLatticeSchemaMarker(dataDir)!;
      writeLatticeSchemaMarker(dataDir, { ...cur, version: 8, minReader: 8 });
      assertCliRefusesCleanly(dataDir, stateFile, /reader version 8|refusing/i);
    }

    // 1b. v8 refusal via SQLite PRAGMA user_version = 8
    {
      const { dataDir, stateFile } = seedAuthoritativeFolder('lattice-bb6-v8-header-', 'v7');
      const db = LatticeDb.open(dataDir);
      db.rawDb.exec('PRAGMA user_version = 8;');
      db.close();
      assertCliRefusesCleanly(dataDir, stateFile, /user_version 8|exceeds supported/i);
    }

    // 2. Tampered migration 007 checksum in schema_migrations
    {
      const { dataDir, stateFile } = seedAuthoritativeFolder('lattice-bb6-tamper-v7-', 'v7');
      const db = LatticeDb.open(dataDir);
      db.transaction((raw) => {
        raw.prepare("UPDATE schema_migrations SET checksum = 'tampered-checksum' WHERE version = 7").run();
      });
      db.close();
      assertCliRefusesCleanly(dataDir, stateFile, /checksum/i);
    }

    // 3. Lingering optional-migration-transition.json journal
    {
      const { dataDir, stateFile, ts } = seedAuthoritativeFolder('lattice-bb6-opt-journal-', 'v6');
      writeOptionalMigrationTransition(dataDir, {
        version: 1,
        migrationVersion: 7,
        feature: 'revision_annotation_provenance',
        state: 'migrating',
        priorMarker: readLatticeSchemaMarker(dataDir) ?? null,
        priorUserVersion: 6,
        startedAt: ts,
      });
      expect(fs.existsSync(optionalMigrationTransitionPath(dataDir))).toBe(true);
      assertCliRefusesCleanly(dataDir, stateFile, /optional-migration-transition\.json|recovery/i);
    }

    // 4. Orphan revision_annotation_provenance in schema.json without schema_migrations row 7
    {
      const { dataDir, stateFile } = seedAuthoritativeFolder('lattice-bb6-orphan-v7-', 'v6');
      const cur = readLatticeSchemaMarker(dataDir)!;
      writeLatticeSchemaMarker(dataDir, {
        ...cur,
        version: 7,
        minReader: 7,
        sqliteOnlyFeatures: [...(cur.sqliteOnlyFeatures ?? []), 'revision_annotation_provenance'],
      });
      assertCliRefusesCleanly(dataDir, stateFile, /revision_annotation_provenance|without committed migration 7/i);
    }

    // 5. Malformed schema.json
    {
      const { dataDir, stateFile } = seedAuthoritativeFolder('lattice-bb6-bad-schema-', 'v6');
      fs.writeFileSync(path.join(dataDir, 'lattice', 'schema.json'), '{not-json', 'utf8');
      assertCliRefusesCleanly(dataDir, stateFile, /schema\.json.*malformed|unreadable/i);
    }

    // 6. Corrupted authoritative metadata['agents_store:orchestration_state']
    {
      const { dataDir, stateFile } = seedAuthoritativeFolder('lattice-bb6-corrupt-orch-', 'v7');
      const db = LatticeDb.open(dataDir);
      db.transaction((raw) => {
        raw.prepare("UPDATE metadata SET value = '{broken-orch' WHERE key = 'agents_store:orchestration_state'").run();
      });
      db.close();
      assertCliRefusesCleanly(dataDir, stateFile, /corrupt|invalid json/i);
    }

    // 7. Tampered orchestration/state.json fence (O-5 SHA-256 mismatch)
    {
      const { dataDir, stateFile } = seedAuthoritativeFolder('lattice-bb6-tamper-fence-', 'v7');
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(stateFile, `${JSON.stringify({ ...parsed, bootCount: 999 }, null, 2)}\n`, 'utf8');
      assertCliRefusesCleanly(dataDir, stateFile, /fencedStateSha256|SHA-256/i);
    }
  });
});
