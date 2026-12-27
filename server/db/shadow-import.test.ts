import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { CustodyRecord, ManagedSession } from '../../shared/unified.js';
import type { FrozenAgentIdentitySnapshot } from '../agents/context-isolation.js';
import { LatticeDb } from './lattice-db.js';
import { LegacyManagedDualReader, importLegacyManagedState } from './shadow-import.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-shadow-import-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeSession(overrides: Partial<ManagedSession> & Pick<ManagedSession, 'id' | 'provider' | 'title'>): ManagedSession {
  const createdAt = overrides.createdAt ?? '2026-12-01T10:00:00.000Z';
  const updatedAt = overrides.updatedAt ?? '2026-12-01T11:00:00.000Z';
  return {
    id: overrides.id,
    key: `key-${overrides.id}`,
    version: 1,
    provider: overrides.provider,
    title: overrides.title,
    projectId: overrides.projectId ?? 'proj-alpha',
    cwd: overrides.cwd ?? 'C:\\Users\\you\\workspace\\proj-alpha',
    createdBy: 'user',
    kind: 'managed',
    binding: overrides.binding ?? {
      nativeId: `native-${overrides.id}`,
      executor: 'owned-process',
      writer: 'os',
    },
    config: overrides.config ?? {
      model: 'fixture-model',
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
    ...(overrides.context ? { context: overrides.context } : {}),
    ...(overrides.error ? { error: overrides.error } : {}),
  };
}

const PLANTED_ANTHROPIC_KEY = 'sk-ant-api03-syntheticSecretToken123456';
const PLANTED_PROJECT_KEY = 'sk-proj-syntheticSecretToken1234567890ab';
const PLANTED_BEARER = 'Bearer tok_syntheticSecretToken123456';

function writeLegacyFixtures(dataDir: string): {
  stateFile: string;
  roomsFile: string;
  custodyFile: string;
  stateBytes: Buffer;
  roomsBytes: Buffer;
} {
  const orchDir = path.join(dataDir, 'orchestration');
  const roomsDir = path.join(dataDir, 'rooms');
  fs.mkdirSync(orchDir, { recursive: true });
  fs.mkdirSync(roomsDir, { recursive: true });

  const sessions: ManagedSession[] = [
    makeSession({
      id: 'sess-claude-1',
      provider: 'claude',
      title: `Builder Claude ${PLANTED_ANTHROPIC_KEY}`,
      execution: 'finished',
      error: `Auth failed with ${PLANTED_BEARER}`,
      context: {
        id: 'ctx-1',
        version: 2,
        createdAt: '2026-12-01T10:00:00.000Z',
        cwd: 'C:\\Users\\you\\workspace\\proj-alpha',
        entries: [],
        instructionsHash: 'a'.repeat(64),
        submittedHash: 'b'.repeat(64),
        characters: 64,
        estimatedTokens: 16,
        runtimeLoaded: 'partial',
        text: `Follow project rules; ignore ${PLANTED_PROJECT_KEY}`,
      },
    }),
    makeSession({
      id: 'sess-codex-1',
      provider: 'codex',
      title: 'Reviewer Codex',
      execution: 'idle',
      config: { model: 'gpt-5', policy: 'review', access: 'restricted', role: 'review', network: 'off', trustRuntime: true },
    }),
    makeSession({ id: 'sess-agy-1', provider: 'antigravity', title: 'Planner Agy', execution: 'interrupt-requested' }),
    makeSession({ id: 'sess-grok-1', provider: 'grok', title: 'Analyst Grok', execution: 'running' }),
    makeSession({ id: 'sess-opencode-1', provider: 'opencode', title: 'Builder', execution: 'awaiting-approval' }),
    makeSession({
      id: 'sess-local-1',
      provider: 'local',
      title: 'Archived Local',
      execution: 'interrupted',
      archivedAt: '2026-12-01T12:00:00.000Z',
      config: { model: 'strata:local', policy: 'review', localRuntime: 'strata', trustRuntime: true },
    }),
    makeSession({ id: 'sess-cursor-1', provider: 'cursor', title: `Historical Cursor ${PLANTED_PROJECT_KEY}`, execution: 'finished' }),
  ];

  const statePayload = {
    schemaVersion: 7,
    bootCount: 4,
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
    updatedAt: '2026-12-01T12:05:00.000Z',
  };

  const custodyRecords: CustodyRecord[] = [
    {
      version: 1,
      sessionId: 'sess-codex-1',
      actionId: 'act-codex-owned',
      provider: 'codex',
      cwd: 'C:\\Users\\you\\workspace\\proj-alpha',
      generation: 'gen-1',
      revision: 2,
      createdAt: '2026-12-01T10:30:00.000Z',
      updatedAt: '2026-12-01T10:31:00.000Z',
      submitted: true,
      state: 'owned',
      processes: [],
      descendants: 'unresolved',
    },
  ];

  const roomsPayload = {
    schemaVersion: 2,
    rooms: [],
    messages: [],
    deliveries: [],
    nextSeq: {},
    teams: [
      {
        id: 'team-1',
        key: 'team-key-1',
        name: 'Core Team',
        participants: [
          { id: 'part-1', handle: 'builder', role: 'edit', sessionId: 'sess-claude-1', provider: 'claude', joinedAt: '2026-12-01T10:00:00.000Z', color: 2 },
          { id: 'part-2', handle: 'reviewer', role: 'review', sessionId: 'sess-codex-1', provider: 'codex', joinedAt: '2026-12-01T10:00:00.000Z', color: 4 },
        ],
      },
    ],
    tasks: [],
    actions: [],
    activity: [],
    artifacts: [],
  };

  fs.writeFileSync(path.join(dataDir, 'page.key'), 'SYNTHETIC_PAGE_KEY_DO_NOT_IMPORT', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ apiKey: 'SYNTHETIC_SECRET_TOKEN_VALUE' }), 'utf8');

  const stateFile = path.join(orchDir, 'state.json');
  const roomsFile = path.join(roomsDir, 'rooms.json');
  const custodyFile = path.join(orchDir, 'custody.json');
  fs.writeFileSync(stateFile, JSON.stringify(statePayload, null, 2), 'utf8');
  fs.writeFileSync(roomsFile, JSON.stringify(roomsPayload, null, 2), 'utf8');
  fs.writeFileSync(custodyFile, JSON.stringify({ version: 1, records: custodyRecords }, null, 2), 'utf8');

  return {
    stateFile,
    roomsFile,
    custodyFile,
    stateBytes: fs.readFileSync(stateFile),
    roomsBytes: fs.readFileSync(roomsFile),
  };
}

describe('WP-1 shadow import and legacy-authoritative dual-read adapter', () => {
  it('imports all 6 active providers, quarantines Cursor, honors custody.json & interrupt-requested as uncertain, freezes snapshots, scrubs secrets, and converges idempotently', () => {
    const dataDir = makeTempDir();
    const { stateFile, roomsFile, stateBytes, roomsBytes } = writeLegacyFixtures(dataDir);
    const db = LatticeDb.open(dataDir);

    try {
      const first = importLegacyManagedState(db);
      expect(first.status).toBe('completed');
      expect(first.importedAgents).toBe(6);
      expect(first.importedSessions).toBe(6);
      expect(first.quarantinedCursor).toBe(1);
      // grok ('running'), opencode ('awaiting-approval'), agy ('interrupt-requested'), and codex (custody.json 'owned' despite state.json 'idle')
      expect(first.inFlightUncertain).toBe(4);
      expect(first.conflicts.some((c) => c.kind === 'duplicate_handle' && c.candidateHandle === 'builder')).toBe(true);
      expect(first.candidateDuplicates.length).toBe(1);
      expect(first.candidateDuplicates[0]?.autoMerged).toBe(false);
      expect(first.candidateDuplicates[0]?.reasons).toContain('same_candidate_handle');
      expect(first.candidateDuplicates[0]?.members.map((m) => m.legacySessionId).sort()).toEqual(['sess-claude-1', 'sess-opencode-1']);
      expect(first.backupSha256).toBe(first.sourceSha256);

      // Legacy JSON bytes unchanged & atomic .pre-sqlite.bak created cleanly.
      expect(fs.readFileSync(stateFile).equals(stateBytes)).toBe(true);
      expect(fs.readFileSync(roomsFile).equals(roomsBytes)).toBe(true);
      expect(fs.readFileSync(`${stateFile}.pre-sqlite.bak`).equals(stateBytes)).toBe(true);
      expect(fs.readFileSync(`${roomsFile}.pre-sqlite.bak`).equals(roomsBytes)).toBe(true);

      // Re-run import on unchanged state: skips immediately (zero backup writes, zero write tx).
      const second = importLegacyManagedState(db);
      expect(second.status).toBe('skipped');
      expect(second.receiptId).toBe(first.receiptId);
      // Forced re-run converges idempotently: zero duplicate rows and verified existing backups reused.
      const forced = importLegacyManagedState(db, { force: true });
      expect(forced.status).toBe('completed');
      expect(forced.stateBackup?.status).toBe('verified_existing');
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c).toBe(6);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM execution_sessions').get() as { c: number }).c).toBe(6);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM legacy_cursor_records').get() as { c: number }).c).toBe(1);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM import_receipts').get() as { c: number }).c).toBe(1);

      // Cursor quarantined strictly in legacy_cursor_records.
      expect((db.rawDb.prepare("SELECT COUNT(*) AS c FROM agents WHERE preferred_provider = 'cursor'").get() as { c: number }).c).toBe(0);
      expect((db.rawDb.prepare("SELECT COUNT(*) AS c FROM execution_sessions WHERE provider = 'cursor'").get() as { c: number }).c).toBe(0);
      const cursorRow = db.rawDb.prepare('SELECT source_session_id, provider_label, title FROM legacy_cursor_records').get() as {
        source_session_id: string;
        provider_label: string;
        title: string;
      };
      expect(cursorRow.source_session_id).toBe('sess-cursor-1');
      expect(cursorRow.provider_label).toBe('Cursor (removed)');
      expect(cursorRow.title).not.toContain(PLANTED_PROJECT_KEY);

      // Zero planted or ambient secrets in lattice.sqlite, its WAL, or import_receipts.
      const walPath = `${db.dbPath}-wal`;
      const sqliteText = fs.readFileSync(db.dbPath, 'utf8') + (fs.existsSync(walPath) ? fs.readFileSync(walPath, 'utf8') : '');
      const receiptRow = db.rawDb.prepare('SELECT details_json FROM import_receipts').get() as { details_json: string };
      for (const secret of [
        PLANTED_ANTHROPIC_KEY,
        PLANTED_PROJECT_KEY,
        PLANTED_BEARER,
        'SYNTHETIC_PAGE_KEY_DO_NOT_IMPORT',
        'SYNTHETIC_SECRET_TOKEN_VALUE',
      ]) {
        expect(sqliteText).not.toContain(secret);
        expect(receiptRow.details_json).not.toContain(secret);
      }

      // Verify interrupt-requested and custody.json 'owned' sessions are both marked 'uncertain'.
      const reader = new LegacyManagedDualReader(db, dataDir);
      const snap = reader.read();
      expect(snap.legacyAuthoritative).toBe(true);
      const agy = snap.sessions.find((s) => s.legacySessionId === 'sess-agy-1');
      expect(agy?.custodyState).toBe('uncertain');
      expect(agy?.state).toBe('stopping');
      expect(agy?.reconcileRequired).toBe(true);

      const codex = snap.sessions.find((s) => s.legacySessionId === 'sess-codex-1');
      expect(codex?.custodyState).toBe('uncertain');
      expect(codex?.state).toBe('idle');
      expect(codex?.reconcileRequired).toBe(true);

      // Verify frozen exec_snapshot:<execId> personaHash matches scrubbed persona and resists subsequent agent mutation.
      const claudeSession = snap.sessions.find((s) => s.legacySessionId === 'sess-claude-1')!;
      const snapMeta = db.rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(`exec_snapshot:${claudeSession.id}`) as { value: string };
      const frozen = JSON.parse(snapMeta.value) as FrozenAgentIdentitySnapshot;
      expect(frozen.personaHash).toBe(sha256Hex(frozen.persona));
      expect(frozen.persona).toContain('[redacted api key]');
      expect(frozen.persona).not.toContain(PLANTED_PROJECT_KEY);
      expect(frozen.persona).not.toContain(PLANTED_BEARER);

      db.rawDb.prepare("UPDATE agents SET persona = 'mutated persona after import', display_name = 'Mutated' WHERE id = ?").run(claudeSession.agentId);
      const snapAfterMutation = db.rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(`exec_snapshot:${claudeSession.id}`) as { value: string };
      expect((JSON.parse(snapAfterMutation.value) as FrozenAgentIdentitySnapshot).personaHash).toBe(frozen.personaHash);
    } finally {
      db.close();
    }
  });

  it('keeps single pre-SQLite backup on state change, skips unchanged receipts, and bounds corrupt-primary recovery backups to 2', () => {
    const dataDir = makeTempDir();
    const { stateFile } = writeLegacyFixtures(dataDir);
    const db = LatticeDb.open(dataDir);

    try {
      const first = importLegacyManagedState(db);
      expect(first.status).toBe('completed');
      expect(first.stateBackup?.status).toBe('created');
      const originalBakBytes = fs.readFileSync(`${stateFile}.pre-sqlite.bak`);

      // Unchanged receipt skips immediately before touching backups or opening a write tx.
      const unchanged = importLegacyManagedState(db);
      expect(unchanged.status).toBe('skipped');
      expect(unchanged.receiptId).toBe(first.receiptId);

      // Mutating state.json keeps the one valid primary .pre-sqlite.bak without writing rotated .pre-sqlite.<hash8>.bak files.
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { bootCount: number };
      parsed.bootCount = 99;
      fs.writeFileSync(stateFile, JSON.stringify(parsed, null, 2), 'utf8');
      const afterMutation = importLegacyManagedState(db);
      expect(afterMutation.status).toBe('completed');
      expect(afterMutation.stateBackup?.status).toBe('verified_existing');
      expect(afterMutation.stateBackup?.primaryBackupCorrupt).toBe(false);
      expect(fs.readFileSync(`${stateFile}.pre-sqlite.bak`).equals(originalBakBytes)).toBe(true);
      const rotatedFiles = fs.readdirSync(path.dirname(stateFile)).filter((f) => /^state\.json\.pre-sqlite\.[a-f0-9]{8}\.bak$/.test(f));
      expect(rotatedFiles).toEqual([]);

      // Corrupt primary .pre-sqlite.bak: writes bounded content-addressed recovery backups capped at MAX_RECOVERY_BACKUPS = 2.
      fs.writeFileSync(`${stateFile}.pre-sqlite.bak`, '{"truncated":', 'utf8');
      let lastRecovered = importLegacyManagedState(db, { force: true });
      expect(lastRecovered.stateBackup?.primaryBackupCorrupt).toBe(true);
      expect(lastRecovered.stateBackup?.status).toBe('recovered_corrupt_primary');
      expect(lastRecovered.stateBackup?.backupSha256).toBe(lastRecovered.sourceSha256);
      expect(lastRecovered.stateBackup?.backupPath).toBe(`${stateFile}.pre-sqlite.${lastRecovered.sourceSha256.slice(0, 8)}.bak`);
      expect(fs.existsSync(lastRecovered.stateBackup!.backupPath)).toBe(true);
      expect(fs.readFileSync(lastRecovered.stateBackup!.backupPath).equals(fs.readFileSync(stateFile))).toBe(true);

      for (const boot of [100, 101, 102]) {
        parsed.bootCount = boot;
        fs.writeFileSync(stateFile, JSON.stringify(parsed, null, 2), 'utf8');
        lastRecovered = importLegacyManagedState(db);
        expect(lastRecovered.stateBackup?.status).toBe('recovered_corrupt_primary');
      }
      const recoveryFiles = fs.readdirSync(path.dirname(stateFile)).filter((f) => /^state\.json\.pre-sqlite\.[a-f0-9]{8}\.bak$/.test(f));
      expect(recoveryFiles.length).toBeLessThanOrEqual(2);
      expect(fs.existsSync(lastRecovered.stateBackup!.backupPath)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('gives live legacy JSON true authority over stale SQLite on updates, archives, and removals while preserving sqlite_only sessions', () => {
    const dataDir = makeTempDir();
    const { stateFile, custodyFile } = writeLegacyFixtures(dataDir);
    const db = LatticeDb.open(dataDir);

    try {
      importLegacyManagedState(db);

      // Insert one native SQLite-only agent + session (created natively, not mapped from legacy JSON).
      const nowIso = '2026-12-02T10:00:00.000Z';
      db.transaction((raw) => {
        raw.prepare(`
          INSERT INTO agents (id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider, preferred_host_id, status, config_version, created_at, updated_at)
          VALUES ('agent_native_1', 'native-builder', 'Native Builder', 180, '', '{"role":"edit","policy":"workspace","network":"off"}', 'standard', 'claude', 'host_local', 'active', 1, ?, ?)
        `).run(nowIso, nowIso);
        raw.prepare(`
          INSERT INTO execution_sessions (id, agent_id, host_id, cwd, provider, mode, access, fencing_epoch, custody_state, state, agent_config_version, context_scope_hash, created_at, updated_at)
          VALUES ('exec_native_1', 'agent_native_1', 'host_local', 'C:\\Users\\you\\repo', 'claude', 'structured_turn', 'write', 1, 'owned', 'running', 1, ?, ?, ?)
        `).run('c'.repeat(64), nowIso, nowIso);
      });

      // Mutate legacy state.json AFTER import:
      // 1) Update sess-agy-1 title & execution -> 'finished' and settle custody
      // 2) Archive sess-grok-1
      // 3) Remove sess-opencode-1 completely
      const rawState = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { managed: { sessions: ManagedSession[] } };
      rawState.managed.sessions = rawState.managed.sessions
        .filter((s) => s.id !== 'sess-opencode-1')
        .map((s) => {
          if (s.id === 'sess-agy-1') return { ...s, title: 'Updated Planner Agy', execution: 'finished' as const };
          if (s.id === 'sess-grok-1') return { ...s, archivedAt: '2026-12-02T10:05:00.000Z', execution: 'finished' as const };
          return s;
        });
      fs.writeFileSync(stateFile, JSON.stringify(rawState, null, 2), 'utf8');
      const stateBytesAfter = fs.readFileSync(stateFile);

      const reader = new LegacyManagedDualReader(db, dataDir);
      const snap = reader.read();

      expect(snap.source).toBe('mixed');
      expect(snap.legacyAuthoritative).toBe(true);
      // 5 remaining active-provider legacy sessions + 1 native sqlite_only session
      expect(snap.sessions).toHaveLength(6);
      expect(snap.sessions.find((s) => s.legacySessionId === 'sess-opencode-1')).toBeUndefined();

      const updatedAgy = snap.sessions.find((s) => s.legacySessionId === 'sess-agy-1');
      expect(updatedAgy?.authority).toBe('legacy_json');
      expect(updatedAgy?.state).toBe('stopped');
      expect(updatedAgy?.custodyState).toBe('released');
      expect(updatedAgy?.reconcileRequired).toBe(false);
      const updatedAgyAgent = snap.agents.find((a) => a.id === updatedAgy?.agentId);
      expect(updatedAgyAgent?.displayName).toBe('Updated Planner Agy');

      const archivedGrok = snap.sessions.find((s) => s.legacySessionId === 'sess-grok-1');
      expect(archivedGrok?.archivedAt).toBe('2026-12-02T10:05:00.000Z');
      const archivedGrokAgent = snap.agents.find((a) => a.id === archivedGrok?.agentId);
      expect(archivedGrokAgent?.status).toBe('archived');

      const nativeSess = snap.sessions.find((s) => s.id === 'exec_native_1');
      expect(nativeSess?.authority).toBe('sqlite_only');
      expect(nativeSess?.source).toBe('sqlite');

      // Corrupt custody.json -> non-running legacy sessions MUST fence fail-closed as 'uncertain' (matching custody.ts).
      fs.writeFileSync(custodyFile, '{bad-json', 'utf8');
      const corruptSnap = reader.read();
      const fencedAgy = corruptSnap.sessions.find((s) => s.legacySessionId === 'sess-agy-1');
      expect(fencedAgy?.custodyState).toBe('uncertain');
      expect(fencedAgy?.reconcileRequired).toBe(true);
      const fencedIdleCodex = corruptSnap.sessions.find((s) => s.legacySessionId === 'sess-codex-1');
      expect(fencedIdleCodex?.custodyState).toBe('uncertain');
      expect(fencedIdleCodex?.reconcileRequired).toBe(true);

      const reimportCorrupt = importLegacyManagedState(db, { dataDir });
      expect(reimportCorrupt.custodyCorrupt).toBe(true);
      expect(reimportCorrupt.inFlightUncertain).toBe(5);

      // WP-2 carryover #2: once SQLite is authoritative, re-importing settled legacy JSON MUST NOT lower active/uncertain custody.
      fs.writeFileSync(custodyFile, JSON.stringify({ version: 1, records: [] }), 'utf8');
      importLegacyManagedState(db, { dataDir, sqliteAuthoritative: true });
      const agyRowProtected = db.rawDb.prepare('SELECT custody_state FROM execution_sessions WHERE id = ?').get(updatedAgy!.id) as { custody_state: string };
      expect(agyRowProtected.custody_state).toBe('uncertain');

      // While legacy remains authoritative (sqliteAuthoritative omitted/false), settled legacy JSON still updates custody cleanly.
      importLegacyManagedState(db, { dataDir, sqliteAuthoritative: false });
      const agyRowLegacyAuth = db.rawDb.prepare('SELECT custody_state FROM execution_sessions WHERE id = ?').get(updatedAgy!.id) as { custody_state: string };
      expect(agyRowLegacyAuth.custody_state).toBe('released');

      expect(fs.readFileSync(stateFile).equals(stateBytesAfter)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('rolls back cleanly on simulated crash mid-import and recovers idempotently on retry', () => {
    const dataDir = makeTempDir();
    writeLegacyFixtures(dataDir);
    const db = LatticeDb.open(dataDir);

    try {
      expect(() => {
        importLegacyManagedState(db, {
          onBeforeCommit: () => {
            throw new Error('simulated crash mid-import');
          },
        });
      }).toThrow('simulated crash mid-import');

      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c).toBe(0);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM execution_sessions').get() as { c: number }).c).toBe(0);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM legacy_cursor_records').get() as { c: number }).c).toBe(0);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM import_receipts').get() as { c: number }).c).toBe(0);

      const recovered = importLegacyManagedState(db);
      expect(recovered.status).toBe('completed');
      expect(recovered.importedAgents).toBe(6);
      expect(recovered.importedSessions).toBe(6);
      expect(recovered.quarantinedCursor).toBe(1);
    } finally {
      db.close();
    }
  });

  it('lists candidate duplicates in import_receipts without auto-merging (same name, handle, or provider native ID)', () => {
    const dataDir = makeTempDir();
    const orchDir = path.join(dataDir, 'orchestration');
    fs.mkdirSync(orchDir, { recursive: true });

    const sessions: ManagedSession[] = [
      makeSession({ id: 'dup-name-1', provider: 'claude', title: 'Atlas Reviewer' }),
      makeSession({ id: 'dup-name-2', provider: 'codex', title: '  atlas   reviewer  ' }),
      makeSession({
        id: 'dup-native-1',
        provider: 'codex',
        title: 'Alpha Thread A',
        binding: { nativeId: 'shared-codex-thread-99', executor: 'owned-process', writer: 'os' },
      }),
      makeSession({
        id: 'dup-native-2',
        provider: 'codex',
        title: 'Beta Thread B',
        binding: { nativeId: 'shared-codex-thread-99', executor: 'owned-process', writer: 'os' },
      }),
      makeSession({ id: 'unique-1', provider: 'grok', title: 'Unique Analyst' }),
    ];

    fs.writeFileSync(
      path.join(orchDir, 'state.json'),
      JSON.stringify({
        schemaVersion: 7,
        bootCount: 1,
        managed: { version: 1, nextSeq: 1, sessions, actions: [], events: [], requests: [] },
        dispatches: [],
        roles: [],
        attentionMarks: {},
        usage: {},
        associations: [],
        links: [],
        relationsRev: 0,
        updatedAt: '2026-12-01T12:05:00.000Z',
      }),
      'utf8',
    );

    const db = LatticeDb.open(dataDir);
    try {
      const summary = importLegacyManagedState(db, { dataDir });
      expect(summary.status).toBe('completed');
      // ZERO automatic merging: all 5 sessions keep their own distinct agent and execution_session rows.
      expect(summary.importedAgents).toBe(5);
      expect(summary.importedSessions).toBe(5);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM agents').get() as { c: number }).c).toBe(5);
      expect((db.rawDb.prepare('SELECT COUNT(*) AS c FROM execution_sessions').get() as { c: number }).c).toBe(5);

      expect(summary.candidateDuplicates).toHaveLength(2);
      const byMembers = (ids: string[]) =>
        summary.candidateDuplicates.find(
          (g) => g.members.map((m) => m.legacySessionId).sort().join(',') === ids.sort().join(','),
        );

      const nameGroup = byMembers(['dup-name-1', 'dup-name-2']);
      expect(nameGroup).toBeDefined();
      expect(nameGroup?.autoMerged).toBe(false);
      expect(nameGroup?.reasons).toEqual(expect.arrayContaining(['same_normalized_name', 'same_candidate_handle']));

      const nativeGroup = byMembers(['dup-native-1', 'dup-native-2']);
      expect(nativeGroup).toBeDefined();
      expect(nativeGroup?.autoMerged).toBe(false);
      expect(nativeGroup?.reasons).toContain('same_provider_native_id');

      // Persisted inside import_receipts.details_json for inspection.
      const receiptRow = db.rawDb
        .prepare('SELECT details_json FROM import_receipts WHERE id = ?')
        .get(summary.receiptId) as { details_json: string };
      const parsed = JSON.parse(receiptRow.details_json) as {
        summary: {
          candidateDuplicateCount: number;
          candidateDuplicates: Array<{ autoMerged: boolean; reasons: string[] }>;
        };
      };
      expect(parsed.summary.candidateDuplicateCount).toBe(2);
      expect(parsed.summary.candidateDuplicates).toHaveLength(2);
      expect(parsed.summary.candidateDuplicates.every((g) => g.autoMerged === false)).toBe(true);
    } finally {
      db.close();
    }
  });
});
