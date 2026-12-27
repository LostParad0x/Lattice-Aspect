import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { ManagedSession } from '../../shared/unified.js';
import { OrchestrationStore } from '../orchestration/store.js';
import { LatticeDb } from './lattice-db.js';
import { canonicalManagedAgentId } from '../agents/agent-id.js';
import { deterministicLegacyExecId, importLegacyManagedState, importLegacyManagedStateChunk, upsertSingleShadowManagedSession } from './shadow-import.js';
import { loadOrchestrationStateFromSqlite, reconcileManagedIdentities, saveOrchestrationStateToSqlite } from '../agents/managed/sqlite-store.js';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function dir() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-lifecycle-')); dirs.push(d); return d; }

function session(id: string, agentId?: string, title = id): ManagedSession {
  return { id, key: `k-${id}`, version: 1, provider: 'codex', title, projectId: 'proj_e', cwd: 'C:\\fixture', createdBy: 'user', kind: 'managed',
    binding: { executor: 'owned-process', writer: 'os' }, config: { model: 'x', policy: 'review', trustRuntime: true }, configVersion: 1,
    connection: 'disconnected', execution: 'idle', outcome: 'unreviewed', createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z', ...(agentId ? { agentId } : {}) } as ManagedSession;
}

function writeState(dataDir: string, sessions: ManagedSession[]) {
  fs.mkdirSync(path.join(dataDir, 'orchestration'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'orchestration', 'state.json'), JSON.stringify({ schemaVersion: 7, bootCount: 0, managed: { version: 1, sessions, actions: [], events: [], requests: [], nextSeq: 1 },
    dispatches: [], roles: [], attentionMarks: {}, usage: {}, associations: [], links: [], relationsRev: 0, updatedAt: '2026-12-13T00:00:00.000Z' }));
}

for (const method of ['full', 'chunk'] as const) {
  it(`Packet E-1 ${method} import preserves the parent's profile through restart, cutover and repeated saves`, () => {
    const data = dir(), parent = session('parent'), owner = canonicalManagedAgentId(parent.id);
    const child = { ...session('child', owner), provider: 'claude' as const, parentSessionId: parent.id };
    writeState(data, [child, parent]);
    let db = LatticeDb.open(data);
    try {
      if (method === 'full') importLegacyManagedState(db);
      else {
        expect(importLegacyManagedStateChunk(db, { sliceSessions: 1 }).done).toBe(false);
        db.close();
        db = LatticeDb.open(data);
        expect(importLegacyManagedStateChunk(db, { sliceSessions: 1 }).done).toBe(true);
      }
      expect(db.rawDb.prepare('SELECT id, display_name, preferred_provider FROM agents').all())
        .toEqual([{ id: owner, display_name: 'parent', preferred_provider: 'codex' }]);
      const check = () => expect(db.rawDb.prepare('SELECT agent_id, provider FROM execution_sessions WHERE id=?')
        .get(deterministicLegacyExecId(child.id))).toEqual({ agent_id: owner, provider: 'claude' });
      check();
      const state = JSON.parse(fs.readFileSync(path.join(data, 'orchestration/state.json'), 'utf8'));
      saveOrchestrationStateToSqlite(db, state);
      saveOrchestrationStateToSqlite(db, state);
      check();
      expect(db.rawDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
  });
}

it('Packet E-1 retires a proven quiet phantom without rewriting its history', () => {
  const data = dir(), parent = session('parent'), child = session('child');
  const old = canonicalManagedAgentId(child.id), owner = canonicalManagedAgentId(parent.id);
  const exec = deterministicLegacyExecId(child.id);
  writeState(data, [parent, child]);
  const db = LatticeDb.open(data);
  try {
    importLegacyManagedState(db);
    db.rawDb.exec('CREATE TABLE historical_reference (agent_id TEXT REFERENCES agents(id))');
    db.rawDb.prepare('INSERT INTO historical_reference VALUES(?)').run(old);
    writeState(data, [parent, session(child.id, owner)]);
    const authoritative = JSON.parse(fs.readFileSync(path.join(data, 'orchestration/state.json'), 'utf8'));
    reconcileManagedIdentities(db, authoritative);
    reconcileManagedIdentities(db, authoritative);
    expect(db.rawDb.prepare('SELECT agent_id FROM execution_sessions WHERE id=?').get(exec)).toEqual({ agent_id: owner });
    expect(db.rawDb.prepare("SELECT id FROM agents WHERE status='active'").all()).toEqual([{ id: owner }]);
    expect(db.rawDb.prepare('SELECT * FROM historical_reference').get()).toEqual({ agent_id: old });
    expect(db.rawDb.prepare("SELECT json_extract(value, '$.agentId') AS id FROM metadata WHERE key=?").get('exec_snapshot:' + exec))
      .toEqual({ id: owner });
    expect(db.rawDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { db.close(); }
});

for (const mode of ['full', 'chunk', 'sync', 'cutover', 'authoritative', 'shadow'] as const) {
  it(`R-1 ${mode} isolates an unsettled old owner and keeps the next session available`, () => {
    const data = dir(), parent = session('parent'), child = session('child');
    const owner = canonicalManagedAgentId(parent.id), exec = deterministicLegacyExecId(child.id);
    const old = { ...child, execution: 'running' as const };
    writeState(data, [parent, old]);
    const db = LatticeDb.open(data);
    try {
      importLegacyManagedState(db);
      if (mode === 'authoritative') {
        const first = new OrchestrationStore(data, undefined, { agentsSqliteEnabled: true, sqliteDb: db });
        expect(first.getAuthoritySummary().authoritativeStore).toBe('sqlite');
      }
      const current = { ...child, agentId: owner, parentSessionId: parent.id };
      if (mode !== 'authoritative') writeState(data, [parent, current, session('good')]);
      const prior = db.rawDb.prepare('SELECT * FROM execution_sessions WHERE id=?').get(exec);
      if (mode === 'full') {
        const report = importLegacyManagedState(db);
        expect(report.conflicts.some(c => c.legacySessionId === 'child' && c.kind === 'identity_unresolved')).toBe(true);
      } else if (mode === 'chunk') {
        for (let i = 0; i < 4; i++) if (importLegacyManagedStateChunk(db, { sliceSessions: 1 }).done) break;
      } else if (mode === 'sync') {
        expect(upsertSingleShadowManagedSession(db, current).synced).toBe(false);
        expect(upsertSingleShadowManagedSession(db, session('good')).synced).toBe(true);
      } else {
        if (mode === 'authoritative') {
          // The older authoritative blob knows the parent. Its normalized projection is still stale.
          const source = loadOrchestrationStateFromSqlite(db);
          source.managed.sessions = [parent, current, session('good')];
          expect(saveOrchestrationStateToSqlite(db, source)).toEqual(['child']);
          const active = new OrchestrationStore(data, undefined, { agentsSqliteEnabled: true, sqliteDb: db });
          expect(active.readOnlyReason).toBeFalsy();
          expect(active.identityHolds).toEqual(['child']);
          expect(active.getAuthoritySummary().authoritativeStore).toBe('sqlite');
          active.state.managed.sessions.find(s => s.id === 'good')!.title = 'Still writable';
          active.save();
          expect(loadOrchestrationStateFromSqlite(db).managed.sessions.find(s => s.id === 'good')?.title).toBe('Still writable');
          expect(db.rawDb.prepare('SELECT * FROM execution_sessions WHERE id=?').get(exec)).toEqual(prior);
          return;
        }
        if (mode === 'shadow') upsertSingleShadowManagedSession(db, session('good'));
        const store = new OrchestrationStore(data, undefined, { agentsSqliteEnabled: mode === 'cutover', sqliteDb: db });
        expect(store.readOnlyReason).toBeFalsy();
        expect(store.state.managed.sessions.some(s => s.id === 'good')).toBe(true);
        expect(store.recovery.join(' ')).toMatch(/child/);
        expect(store.identityHolds).toEqual(['child']);
        expect(store.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
        expect(store.identityHoldReason('good')).toBeUndefined();
        store.state.managed.sessions.find(s => s.id === 'good')!.title = 'Saved';
        store.save();
        const next = new OrchestrationStore(data, undefined, { agentsSqliteEnabled: mode === 'cutover', sqliteDb: db });
        expect(next.readOnlyReason).toBeFalsy();
        expect(next.identityHolds).toEqual(['child']);
        expect(next.state.managed.sessions.find(s => s.id === 'good')?.title).toBe('Saved');
        expect(db.rawDb.prepare("SELECT key FROM metadata WHERE key IN ('agents_store:initialized','agents_store:orchestration_state','agents_sqlite_authoritative')").all()).toEqual([]);
      }
      expect(db.rawDb.prepare('SELECT * FROM execution_sessions WHERE id=?').get(exec)).toEqual(prior);
      expect(db.rawDb.prepare('SELECT agent_id FROM execution_sessions WHERE id=?').get(deterministicLegacyExecId('good')))
        .toEqual({ agent_id: canonicalManagedAgentId('good') });
    } finally { db.close(); }
  });
}

it('R-1 preserves an archived parent, refuses an unrelated binding, and retries without guessing', () => {
  const data = dir(), db = LatticeDb.open(data);
  try {
    const parent = { ...session('original'), archivedAt: '2026-12-13T00:01:00.000Z' };
    const child = session('sibling', canonicalManagedAgentId(parent.id));
    writeState(data, [child, parent]);
    importLegacyManagedState(db);
    upsertSingleShadowManagedSession(db, child);
    expect(db.rawDb.prepare('SELECT status FROM agents WHERE id=?').get(child.agentId!)).toEqual({ status: 'archived' });
    const disputed = { ...child, agentId: canonicalManagedAgentId('different') };
    writeState(data, [disputed, session('safe')]);
    for (let i = 0; i < 2; i++) {
      const result = importLegacyManagedState(db);
      expect(result.conflicts).toContainEqual(expect.objectContaining({ legacySessionId: child.id, kind: 'identity_unresolved' }));
      expect(result.importedSessions).toBe(1);
      expect(db.rawDb.prepare('SELECT agent_id FROM execution_sessions WHERE id=?').get(deterministicLegacyExecId(child.id))).toEqual({ agent_id: child.agentId });
      expect(db.rawDb.prepare('SELECT id FROM agents WHERE id=?').get(disputed.agentId)).toBeUndefined();
    }
  } finally { db.close(); }
});

it('Packet E-4 freezes an incarnation once, records the prior one and narrows trust on recreation', () => {
  const data = dir(), db = LatticeDb.open(data), id = 'same-key';
  try {
    writeState(data, [session(id)]);
    const state = JSON.parse(fs.readFileSync(path.join(data, 'orchestration/state.json'), 'utf8'));
    const start = { ...session(id, undefined, 'Old'), config: { model: 'x', policy: 'review', approvals: 'trusted', trustRuntime: true } };
    const save = (...sessions: unknown[]) => saveOrchestrationStateToSqlite(db, { ...state, managed: { ...state.managed, sessions } });
    const current = () => JSON.parse((db.rawDb.prepare('SELECT value FROM metadata WHERE key=?')
      .get('exec_snapshot:' + deterministicLegacyExecId(id)) as { value: string }).value);
    save(start);
    const original = current();
    expect(original.trustTier).toBe('trusted');
    save({ ...start, title: 'Ordinary edit' });
    expect(current()).toEqual(original);
    save();
    save(session(id, undefined, 'New'));
    expect(current().displayName).toBe('New');
    expect(current().trustTier).not.toBe('trusted');
    expect(db.rawDb.prepare("SELECT value FROM metadata WHERE key LIKE 'exec_snapshot_history:%'").all())
      .toEqual([{ value: JSON.stringify(original) }]);
  } finally { db.close(); }
});

it('Packet E-6 retires an unused pre-cutover shadow but preserves an unmatched row after an empty authoritative roster', () => {
  const data = dir(), db = LatticeDb.open(data);
  try {
    writeState(data, []);
    const empty = JSON.parse(fs.readFileSync(path.join(data, 'orchestration/state.json'), 'utf8'));
    upsertSingleShadowManagedSession(db, session('withdrawn'));
    saveOrchestrationStateToSqlite(db, empty);
    expect(db.rawDb.prepare('SELECT status FROM agents').get()).toEqual({ status: 'tombstoned' });
    expect(db.rawDb.prepare("SELECT key FROM metadata WHERE key='withdrawn_session:withdrawn'").get()).toBeTruthy();
    upsertSingleShadowManagedSession(db, session('history'));
    saveOrchestrationStateToSqlite(db, empty);
    expect(db.rawDb.prepare('SELECT status FROM agents WHERE id=?').get(canonicalManagedAgentId('history'))).toEqual({ status: 'active' });
  } finally { db.close(); }
});
