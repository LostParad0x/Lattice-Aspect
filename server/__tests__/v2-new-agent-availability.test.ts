import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteRoomStorage, emptyRoomState } from '../orchestration/rooms-storage.js';
import { emptyOrchestration } from '../orchestration/store.js';
import { executeAgentsSqliteCutover } from '../agents/registry-cutover.js';
import { saveOrchestrationStateToSqlite } from '../agents/managed/sqlite-store.js';
import { LatticeDb } from '../db/lattice-db.js';
import { checkAgentsCutoverCompatibility } from '../db/data-schema.js';
import { ensureInstance } from '../system/build-records.js';
import { createContext, type AppContext } from '../app.js';
import { loadConfig } from '../config.js';
import { beginReleaseStorage, firstStartStorageFlags, followCutOverSqliteAuthority } from '../native-hosts/follow-sqlite-authority.js';
import { recordOrigin } from '../config/origin.js';
import { DEFAULT_NATIVE_HOST_FLAGS, NATIVE_AGENTS_SQLITE_SWITCH, NATIVE_ROOMS_SQLITE_SWITCH } from '../native-hosts/flags.js';
import { LOCAL_NOT_SET_UP, managedAvailability } from '../agents/managed/runtime-availability.js';

// The owner’s v2 (2026-12-10): New agent offered no runtime. Its data folder had been cut over to SQLite agent authority by a
// run with LATTICE_NATIVE_AGENTS_SQLITE=on; later runs left the switch unset, so the operations store opened read-only
// and that one reason came back as every runtime's availability. OpenCode and Local were never in the status at all.

const dirs: string[] = [];
const contexts: AppContext[] = [];
const tempDir = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; };

afterEach(async () => {
  for (const ctx of contexts.splice(0)) {
    ctx.agentRegistryShadow?.stopStartupShadowImport();
    ctx.agentRegistryShadow?.stopDriftSchedule();
    await ctx.rooms.stop();
    await ctx.orchestration.stop();
    await ctx.agents.managed?.shutdown();
    await ctx.nativeHosts?.stop();
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function open(dataDir: string, flags: Record<string, boolean>, newReleaseFolder = false): Promise<AppContext> {
  const ctx = createContext(loadConfig({ dataDir, port: 49481, roots: [projectOf(dataDir)] }), { seedReal: false, discoverVault: false, nativeHostFlags: flags, newReleaseFolder });
  contexts.push(ctx);
  await ctx.nativeHosts?.start();
  return ctx;
}

async function close(ctx: AppContext) {
  contexts.splice(contexts.indexOf(ctx), 1);
  ctx.agentRegistryShadow?.stopStartupShadowImport();
  ctx.agentRegistryShadow?.stopDriftSchedule();
  await ctx.rooms.stop();
  await ctx.orchestration.stop();
  await ctx.agents.managed?.shutdown();
  await ctx.nativeHosts?.stop();
}

const projectOf = (dataDir: string) => { const d = path.join(path.dirname(dataDir), 'project'); fs.mkdirSync(d, { recursive: true }); return d; };
const sealed = (ctx: AppContext) => (ctx.agents.managed as unknown as { availability(): string | undefined }).availability();

describe('a data folder already cut over to SQLite agent authority', () => {
  it('is followed when nobody chose the switch, so New agent is not sealed; an explicit off still fences it', async () => {
    const dataDir = path.join(tempDir('lattice-follow-authority-'), 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    // the cutover, as a run with the switch on makes it
    const first = await open(dataDir, { shadowDb: true, agentsSqlite: true });
    expect(sealed(first)).toBeUndefined();
    await close(first);
    expect(fs.existsSync(path.join(dataDir, 'lattice', 'agents-sqlite-authority.json'))).toBe(true);

    // the switch unset (its default is off): the folder's own authority is followed, nothing is read-only
    const followed = await open(dataDir, { shadowDb: true });
    expect(sealed(followed)).toBeUndefined();
    expect(followed.orchestration.store.readOnlyReason).toBeUndefined();
    await close(followed);

    // an explicit off keeps the rollback fence, as before
    const off = await open(dataDir, { shadowDb: true, agentsSqlite: false });
    expect(sealed(off)).toMatch(/cut over so SQLite is the authoritative store/);
    await close(off);
  }, 60_000);

  it('the helper follows only an authoritative, readable Agents cutover and never overrides an explicit choice', async () => {
    const dataDir = path.join(tempDir('lattice-follow-helper-'), 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    // nothing cut over: nothing followed
    expect(followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dataDir, {}, none).followed).toEqual({ agents: false, rooms: false });

    const first = await open(dataDir, { shadowDb: true, agentsSqlite: true });
    await close(first);

    expect(followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dataDir, {}, none)).toEqual({ flags: { ...DEFAULT_NATIVE_HOST_FLAGS, agentsSqlite: true }, followed: { agents: true, rooms: false } });
    // the environment switch set either way, or a caller's explicit agentsSqlite, wins
    expect(followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dataDir, { [NATIVE_AGENTS_SQLITE_SWITCH]: 'off' }, none).followed.agents).toBe(false);
    expect(followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dataDir, {}, { agentsSqlite: true, roomsSqlite: false }).followed.agents).toBe(false);
  }, 60_000);
});

// Aura's review (2026-12-10): a folder cut over for Rooms too keeps that authority, or Teams and shared conversations stay
// read-only while agents work again.
async function cutOverRooms(dataDir: string, flags: Record<string, boolean> = { shadowDb: true, roomsSqlite: true }): Promise<string> {
  const ctx = await open(dataDir, flags);
  const projectDir = projectOf(dataDir);
  ctx.store.state.projects.push({ id: 'proj_follow', name: 'Follow Project', rootPath: projectDir, archived: false } as never);
  const managed = ctx.agents.managed!;
  const make = (provider: 'claude' | 'codex') => managed.create({ provider, projectId: 'proj_follow', cwd: projectDir, idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const a = make('claude'), b = make('codex');
  const team = ctx.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Follow Team', objective: 'Stays writable', projectId: 'proj_follow', isolation: 'shared', participants: [{ sessionId: a.id, handle: 'alpha', role: 'Builder' }, { sessionId: b.id, handle: 'beta', role: 'Reviewer' }] });
  await close(ctx);
  expect(fs.existsSync(path.join(dataDir, 'rooms', 'sqlite-authority.json'))).toBe(true);
  return team.team.id;
}

describe('release storage on first start', () => {
  it('fences a failed first Rooms save and retries only the unfinished store on restart', async () => {
    const dir = tempDir('lattice-first-fail-');
    recordOrigin(dir, false);
    const env = { LATTICE_NATIVE_SHADOW_DB: 'off', LATTICE_NATIVE_HOSTS: 'off' };
    const first = beginReleaseStorage(dir, env, {});
    expect(first?.flags).toMatchObject({ agentsSqlite: true, roomsSqlite: true });
    expect(ensureInstance(dir)).toBeDefined();
    const fail = vi.spyOn(SqliteRoomStorage.prototype, 'save').mockImplementationOnce(() => { throw new Error('disk failed'); });
    let ctx: AppContext;
    try { ctx = await open(dir, { ...first!.flags, shadowDb: false }, true); } finally { fail.mockRestore(); }
    expect(ctx.rooms.readOnlyReason).toMatch(/first|initial/i);
    expect(ctx.nativeHosts!.status().roomsSqlite).toMatchObject({ active: false, routing: 'initialization-failed' });
    expect(ctx.nativeHosts!.status().tracks.find(t => t.id === 'B-rooms-shadow')?.summary).toContain('read-only');
    expect(ctx.orchestration.store.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    await close(ctx);
    const back = beginReleaseStorage(dir, env, {});
    expect(back?.flags).toEqual({ roomsSqlite: true });
    const resumed = await open(dir, { ...back!.flags, shadowDb: false }, true);
    expect(resumed.rooms.readOnlyReason).toBeUndefined();
    expect(resumed.nativeHosts!.status().roomsSqlite.active).toBe(true);
    expect(resumed.orchestration.store.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(checkAgentsCutoverCompatibility(dir, { supportedReaderVersion: 1, agentsSqliteEnabled: true }).refused).toBe(true);
    back!.complete();
    await close(resumed);
    expect(beginReleaseStorage(dir, env, {})).toBeUndefined();
  }, 60_000);

  it.each(['rooms', 'agents'])('finishes a fresh %s setup interrupted after fencing but before the database commit', async which => {
    const dir = tempDir('lattice-empty-fenced-');
    recordOrigin(dir, false);
    expect(beginReleaseStorage(dir, {}, {})).toBeDefined();
    ensureInstance(dir);
    const crash = () => { throw new Error('power loss'); };
    if (which === 'rooms') {
      const store = new SqliteRoomStorage({ dataDir: dir, onAfterSentinelBeforeDbCommit: crash });
      expect(() => store.save(emptyRoomState())).toThrow(/interrupted/i);
    } else {
      const db = LatticeDb.open(dir);
      try {
        saveOrchestrationStateToSqlite(db, emptyOrchestration());
        expect(() => executeAgentsSqliteCutover(dir, { db, onAfterFenceBeforeDbCommit: crash })).toThrow(/power loss/);
      } finally { db.close(); }
    }
    const pending = beginReleaseStorage(dir, {}, {})!;
    expect(pending.flags).toEqual({ agentsSqlite: true, roomsSqlite: true });
    const next = await open(dir, { ...pending.flags, shadowDb: false }, true);
    expect(next.orchestration.store.readOnlyReason).toBeUndefined();
    expect(next.orchestration.store.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(next.rooms.readOnlyReason).toBeUndefined();
    expect(next.nativeHosts!.status().roomsSqlite.active).toBe(true);
    pending.complete();
    await close(next);
  }, 60_000);

  it('a pending first start cannot convert legacy files or override an explicit off', () => {
    const dir = tempDir('lattice-first-legacy-');
    recordOrigin(dir, false);
    expect(beginReleaseStorage(dir, {}, {})).toBeDefined();
    ensureInstance(dir);
    fs.mkdirSync(path.join(dir, 'rooms'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'rooms', 'rooms.json'), JSON.stringify(emptyRoomState()));
    const retry = beginReleaseStorage(dir, {}, {});
    expect(retry?.flags).toEqual({ agentsSqlite: true });
    expect(beginReleaseStorage(dir, { [NATIVE_AGENTS_SQLITE_SWITCH]: 'off' }, {})?.flags).toEqual({});
    expect(beginReleaseStorage(dir, {}, { agentsSqlite: false })?.flags).toEqual({ agentsSqlite: false });
  });

  it('does not trust a pending setup record from another folder or a corrupt record', () => {
    const dir = tempDir('lattice-setup-mismatch-');
    recordOrigin(dir, false);
    const pending = path.join(dir, 'sqlite-setup.pending.json');
    fs.writeFileSync(pending, JSON.stringify({ version: 1, origin: 'different', agents: true, rooms: true }));
    expect(() => beginReleaseStorage(dir, {}, {})).toThrow(/does not match/);
    fs.writeFileSync(pending, '{');
    expect(() => beginReleaseStorage(dir, {}, {})).toThrow(/invalid/i);
    expect(fs.existsSync(path.join(dir, 'instance.json'))).toBe(false);
  });

  it('opens Rooms writable on the first restart when the database commit preceded its marker', async () => {
    const dir = tempDir('lattice-first-rooms-crash-');
    const store = new SqliteRoomStorage({ dataDir: dir, onAfterDbCommitBeforeJournalRemove: () => { throw new Error('power loss'); } });
    expect(() => store.save(emptyRoomState())).toThrow(/interrupted/i);
    expect(fs.existsSync(path.join(dir, 'rooms', 'sqlite-authority.json'))).toBe(false);
    const follow = (env: NodeJS.ProcessEnv) => followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dir, env, { agentsSqlite: false, roomsSqlite: false });
    expect(follow({ [NATIVE_ROOMS_SQLITE_SWITCH]: 'off' }).followed.rooms).toBe(false);
    const journal = path.join(dir, 'lattice', 'rooms-cutover-transition.json');
    const original = fs.readFileSync(journal);
    fs.writeFileSync(journal, JSON.stringify({ ...JSON.parse(original.toString()), cutoverId: randomUUID() }));
    expect(follow({}).followed.rooms).toBe(false);
    fs.writeFileSync(journal, original);
    expect(follow({}).followed.rooms).toBe(true);
    const next = await open(dir, { shadowDb: true });
    expect(next.rooms.storageBackend).toBe('sqlite');
    expect(next.rooms.readOnlyReason).toBeUndefined();
    expect(fs.existsSync(path.join(dir, 'rooms', 'sqlite-authority.json'))).toBe(true);
    await close(next);
  }, 60_000);

  it('opens Agents writable on the first restart when the database commit preceded its marker', async () => {
    const dir = tempDir('lattice-first-agents-crash-'), db = LatticeDb.open(dir);
    try {
      saveOrchestrationStateToSqlite(db, emptyOrchestration());
      expect(() => executeAgentsSqliteCutover(dir, { db, onAfterDbCommitBeforeJournalRemove: () => { throw new Error('power loss'); } })).toThrow(/power loss/);
    } finally { db.close(); }
    expect(fs.existsSync(path.join(dir, 'lattice', 'agents-sqlite-authority.json'))).toBe(false);
    const follow = (env: NodeJS.ProcessEnv) => followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dir, env, { agentsSqlite: false, roomsSqlite: false });
    expect(follow({ [NATIVE_AGENTS_SQLITE_SWITCH]: 'off' }).followed.agents).toBe(false);
    const journal = path.join(dir, 'lattice', 'agents-cutover-transition.json');
    const original = fs.readFileSync(journal);
    fs.writeFileSync(journal, JSON.stringify({ ...JSON.parse(original.toString()), cutoverId: randomUUID() }));
    expect(follow({}).followed.agents).toBe(false);
    fs.writeFileSync(journal, original);
    expect(follow({}).followed.agents).toBe(true);
    const next = await open(dir, { shadowDb: true });
    expect(next.orchestration.store.readOnlyReason).toBeUndefined();
    expect(next.orchestration.store.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(fs.existsSync(path.join(dir, 'lattice', 'agents-sqlite-authority.json'))).toBe(true);
    await close(next);
  }, 60_000);

  it('persists both markers even if the first user quits without creating a room', async () => {
    const dir = tempDir('lattice-first-quit-');
    recordOrigin(dir, false);
    const first = await open(dir, { shadowDb: true, ...firstStartStorageFlags(dir, {}, {}) }, true);
    await close(first);
    const next = await open(dir, { shadowDb: true });
    const status = next.nativeHosts!.status();
    expect(status.agentsSqlite).toMatchObject({ active: true, backend: 'sqlite', routing: 'sqlite-authoritative' });
    expect(status.roomsSqlite).toMatchObject({ active: true, backend: 'sqlite', routing: 'sqlite-authoritative' });
    await close(next);
  }, 60_000);

  it('reports the actual Rooms store separately when only Agents uses SQLite', async () => {
    const ctx = await open(tempDir('lattice-split-store-'), { shadowDb: true, agentsSqlite: true, roomsSqlite: false });
    const status = ctx.nativeHosts!.status();
    expect(status.agentsSqlite.authoritativeStore).toBe('sqlite');
    expect(status.roomsSqlite).toMatchObject({ active: false, backend: 'json', authoritativeStore: 'legacy-json' });
    expect(status.tracks.find(t => t.id === 'B-rooms-shadow')?.summary).toContain('rooms.json remains authoritative');
    await close(ctx);
  }, 60_000);

  it('uses both SQLite stores from the first write, then follows the actual markers on restart', async () => {
    const dir = tempDir('lattice-first-data-');
    recordOrigin(dir, false);
    fs.writeFileSync(path.join(dir, 'config.json'), '{"configVersion":1}');
    const initial = firstStartStorageFlags(dir, {}, {});
    expect(initial).toEqual({ agentsSqlite: true, roomsSqlite: true });
    const team = await cutOverRooms(dir, { shadowDb: true, ...initial });
    expect(firstStartStorageFlags(dir, {}, {})).toBeUndefined();
    const next = await open(dir, { shadowDb: true });
    expect(next.orchestration.store.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(next.rooms.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(next.rooms.teams.list({ archived: false }).some(t => t.id === team)).toBe(true);
    expect(next.agents.managed!.list().length).toBe(2);
    expect(sealed(next)).toBeUndefined();
    await close(next);
  }, 60_000);

  it('keeps the explicit choice for each store and never infers a new install from missing authority files', () => {
    const dir = tempDir('lattice-first-options-');
    recordOrigin(dir, false);
    expect(firstStartStorageFlags(dir, { [NATIVE_AGENTS_SQLITE_SWITCH]: 'off' }, {})).toEqual({ roomsSqlite: true });
    expect(firstStartStorageFlags(dir, { [NATIVE_ROOMS_SQLITE_SWITCH]: 'off' }, { agentsSqlite: false })).toEqual({ agentsSqlite: false });
    for (const name of ['rooms', 'orchestration', 'lattice', 'instance.json', 'workspace.json', 'unknown-state']) {
      const existing = tempDir('lattice-kept-data-');
      recordOrigin(existing, false);
      fs.writeFileSync(path.join(existing, name), 'existing');
      expect(firstStartStorageFlags(existing, {}, {})).toBeUndefined();
      expect(fs.readFileSync(path.join(existing, name), 'utf8')).toBe('existing');
    }
  });
});
const roomsSealed = (ctx: AppContext) => (ctx.rooms as unknown as { readOnlyReason?: string }).readOnlyReason;
const none = { agentsSqlite: false, roomsSqlite: false };

describe('a data folder already cut over to SQLite Rooms authority', () => {
  const fresh = (prefix: string) => { const d = path.join(tempDir(prefix), 'data'); fs.mkdirSync(d, { recursive: true }); return d; };

  it('cut over, then the switch unset: Teams stay writable from SQLite', async () => {
    const dataDir = fresh('lattice-follow-rooms-');
    const teamId = await cutOverRooms(dataDir);
    expect(followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dataDir, {}, none).followed).toEqual({ agents: false, rooms: true });
    const ctx = await open(dataDir, { shadowDb: true });
    expect(roomsSealed(ctx)).toBeUndefined();
    expect(ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(ctx.rooms.teams.list({ archived: false }).some((t: { id: string }) => t.id === teamId)).toBe(true);
    await close(ctx);
  }, 60_000);

  it('an explicit off keeps the rollback fence (the switch, or a caller’s explicit flag)', async () => {
    const dataDir = fresh('lattice-follow-rooms-off-');
    await cutOverRooms(dataDir);
    expect(followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dataDir, { [NATIVE_ROOMS_SQLITE_SWITCH]: 'off' }, none).followed.rooms).toBe(false);
    const ctx = await open(dataDir, { shadowDb: true, roomsSqlite: false });
    expect(roomsSealed(ctx)).toMatch(/SQLite/i);
    expect(ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('refused-rollback');
    await close(ctx);
  }, 60_000);

  it('a folder never migrated stays as it was: nothing is cut over', async () => {
    const dataDir = fresh('lattice-follow-rooms-none-');
    expect(followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dataDir, {}, none).followed).toEqual({ agents: false, rooms: false });
    const ctx = await open(dataDir, { shadowDb: true });
    expect(roomsSealed(ctx)).toBeUndefined();
    expect(ctx.rooms.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
    await close(ctx);
    expect(fs.existsSync(path.join(dataDir, 'rooms', 'sqlite-authority.json'))).toBe(false);
  }, 60_000);

  it('a data version this build cannot read is not followed, and Rooms stay fenced', async () => {
    const dataDir = fresh('lattice-follow-rooms-newer-');
    await cutOverRooms(dataDir);
    const schemaFile = path.join(dataDir, 'lattice', 'schema.json');
    const schema = JSON.parse(fs.readFileSync(schemaFile, 'utf8')) as { version: number; minReader: number };
    fs.writeFileSync(schemaFile, JSON.stringify({ ...schema, version: 99, minReader: 99 }));
    expect(followCutOverSqliteAuthority(DEFAULT_NATIVE_HOST_FLAGS, dataDir, {}, none).followed.rooms).toBe(false);
    const ctx = await open(dataDir, { shadowDb: true });
    expect(roomsSealed(ctx)).toBeDefined();
    await close(ctx);
  }, 60_000);
});

describe('the status route answers for every runtime New agent offers', () => {
  const hermesFile = () => { const d = tempDir('lattice-hermes-'); const f = path.join(d, 'hermes.exe'); fs.writeFileSync(f, ''); return f; };
  const ctxWith = (o: { endpoints?: number; profiles?: Array<{ backend: string; startable: boolean }>; hermesBinary?: string }) => ({
    config: { local: { endpoints: Array.from({ length: o.endpoints ?? 0 }, (_, i) => ({ id: `e${i}` })) }, providers: { hermesBinary: o.hermesBinary ?? path.join(tempDir('lattice-nohermes-'), 'missing', 'hermes.exe') } },
    localProfiles: { report: () => ({ profiles: (o.profiles ?? []).map((p) => ({ profile: { backend: p.backend }, startable: p.startable })) }) },
  }) as unknown as Parameters<typeof managedAvailability>[0];

  it('includes OpenCode and Local with what admission answers', () => {
    const av = managedAvailability(ctxWith({ endpoints: 1 }), (p) => (p === 'opencode' ? 'OpenCode’s supported native executable was not found.' : undefined));
    expect(Object.keys(av).sort()).toEqual(['antigravity', 'claude', 'codex', 'grok', 'local', 'opencode']);
    expect(av.opencode).toMatch(/OpenCode/);
    expect(av.codex).toBeNull();
    expect(av.local).toBeNull();
  });

  it('calls Local not set up only when neither a model server nor Hermes is there', () => {
    expect(managedAvailability(ctxWith({}), () => undefined).local).toBe(LOCAL_NOT_SET_UP);
    expect(LOCAL_NOT_SET_UP).toMatch(/^Not set up/);
    expect(managedAvailability(ctxWith({ profiles: [{ backend: 'llama-cpp', startable: false }] }), () => undefined).local).toBe(LOCAL_NOT_SET_UP);
    expect(managedAvailability(ctxWith({ profiles: [{ backend: 'llama-cpp', startable: true }] }), () => undefined).local).toBeNull();
    expect(managedAvailability(ctxWith({ hermesBinary: hermesFile() }), () => undefined).local).toBeNull();
    // a Local refused by admission (its module off, or execution sealed) says that instead
    expect(managedAvailability(ctxWith({ endpoints: 1 }), (p) => (p === 'local' ? 'Local models is off.' : undefined)).local).toBe('Local models is off.');
  });

  it('a sealed service names its one reason for every runtime, as Robin’s v2 did', () => {
    const av = managedAvailability(ctxWith({ endpoints: 1 }), () => 'Execution is sealed.');
    expect(new Set(Object.values(av))).toEqual(new Set(['Execution is sealed.']));
  });
});
