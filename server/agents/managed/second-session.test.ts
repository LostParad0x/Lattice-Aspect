import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCESS_CONTRACT } from '../../../shared/access.js';
import type { ManagedConfig, ManagedSession } from '../../../shared/unified.js';
import { createApp, createContext, type AppContext } from '../../app.js';
import { loadConfig } from '../../config.js';
import { gitExecutable } from '../../lib/git-safety.js';
import { pageCookieName } from '../../lib/page-key.js';
import { canonicalManagedAgentId } from '../agent-id.js';
import { AgentRegistry } from '../registry.js';
import { assertNoConfigWidening } from './second-session.js';
import { deterministicLegacyExecId, upsertSingleShadowManagedSession } from '../../db/shadow-import.js';
import { LatticeDb } from '../../db/lattice-db.js';
import { OrchestrationStore } from '../../orchestration/store.js';
import { RuntimeCustody } from './custody.js';
import { tmpDir } from '../../__tests__/helpers.js';

const GIT = gitExecutable();
const openContexts: AppContext[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = tmpDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const exe = GIT;
  if (!exe) throw new Error('git executable not available');
  const res = spawnSync(
    exe,
    ['-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'init.defaultBranch=main', ...args],
    { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', windowsHide: true, timeout: 20_000 },
  );
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

function initGitRepo(prefix = 'aos-r5-repo-'): string {
  const dir = makeTempDir(prefix);
  runGit(dir, ['init', '-q']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# R5 Test Repo\n', 'utf8');
  runGit(dir, ['add', 'README.md']);
  runGit(dir, ['commit', '-q', '-m', 'initial commit']);
  return dir;
}

function defaultConfig(overrides: Partial<ManagedConfig> = {}): ManagedConfig {
  return {
    model: 'claude-fixture-model',
    effort: 'medium',
    policy: 'workspace',
    access: 'restricted',
    role: 'edit',
    network: 'off',
    approvals: 'scoped',
    trustRuntime: true,
    ...overrides,
  };
}

async function setupApp(opts: {
  root?: string;
  repoDir?: string;
  nonGitDir?: string;
  shadowDb?: boolean;
  agentsSqlite?: boolean;
  worktreeRoot?: string;
  extraRoots?: string[];
} = {}) {
  const root = opts.root ?? makeTempDir('aos-r5-env-');
  const dataDir = path.join(root, 'data');
  const worktreesDir = opts.worktreeRoot ?? path.join(root, 'worktrees');
  const repoDir = opts.repoDir ?? initGitRepo('aos-r5-proj-');
  const nonGitDir = opts.nonGitDir ?? makeTempDir('aos-r5-nongit-');
  const roots = [root, repoDir, nonGitDir, ...(opts.extraRoots ?? [])];
  const cfg = loadConfig({
    repoRoot: root,
    dataDir,
    vaultPath: path.join(root, 'missing-vault'),
    roots,
    providers: {
      claudeBinary: 'definitely-not-a-real-binary-aos',
      codexBinary: 'definitely-not-a-real-binary-aos2',
      antigravityBinary: 'definitely-not-a-real-binary-aos3',
      grokBinary: 'definitely-not-a-real-binary-aos4',
      opencodeBinary: 'definitely-not-a-real-binary-aos6',
      hermesBinary: 'definitely-not-a-real-binary-aos7',
      allowManagedSessions: true,
    },
    local: { strataUrl: 'http://127.0.0.1:9', keyEnv: 'AOS_TEST_NO_KEY', configured: false },
    attachments: { root: path.join(root, 'attachments') },
    paths: {
      home: path.join(root, 'home'),
      worktrees: worktreesDir,
    },
    // the worktree root loadConfig reads (paths.worktrees alone is recomputed from it): the test's own folder, never
    // %LOCALAPPDATA%\Agentic OS\worktrees (2026-12-10)
    teams: { worktreeRoot: worktreesDir },
  });
  (cfg as { vaultPath: string | null }).vaultPath = null;

  const ctx = createContext(cfg, {
    seedReal: false,
    discoverVault: false,
    ...(opts.shadowDb || opts.agentsSqlite
      ? {
          nativeHostFlags: {
            shadowDb: true,
            agentRegistryRead: true,
            agentsSqlite: Boolean(opts.agentsSqlite),
          },
        }
      : {}),
  });
  openContexts.push(ctx);
  if ((opts.shadowDb || opts.agentsSqlite) && ctx.nativeHosts) {
    await ctx.nativeHosts.start();
    if (opts.agentsSqlite && ctx.nativeHosts.persistence?.isOpen) {
      ctx.orchestration.store.attachSharedSqlite(() => (ctx.nativeHosts?.persistence?.isOpen ? ctx.nativeHosts.persistence.db : undefined));
    }
    await ctx.agentRegistryShadow?.whenStartupImportIdle();
  }

  const nowIso = new Date().toISOString();
  ctx.store.state.projects.push(
    {
      id: 'proj-r5-git',
      name: 'R5 Git Project',
      slug: 'r5-git-project',
      rootPath: repoDir,
      status: 'active',
      tags: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'proj-r5-nongit',
      name: 'R5 Non-Git Project',
      slug: 'r5-nongit-project',
      rootPath: nonGitDir,
      status: 'active',
      tags: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'proj-r5-blocked',
      name: 'R5 Blocked Data Folder',
      slug: 'r5-blocked',
      rootPath: dataDir,
      status: 'active',
      tags: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  );

  const app = createApp(ctx);
  const origin = `http://127.0.0.1:${cfg.port}`;
  const cookie = `${pageCookieName(cfg.port)}=${ctx.page.session}`;
  const approval = ctx.orchestration.approvalToken;

  async function req(method: string, urlPath: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${cfg.port}`,
      cookie,
      ...(method !== 'GET' ? { origin, 'x-agentic-os-approval': approval, 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    };
    const res = await app.request(`${origin}${urlPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  return { ctx, app, cfg, root, repoDir, nonGitDir, dataDir, req };
}

afterEach(async () => {
  while (openContexts.length > 0) {
    const ctx = openContexts.pop()!;
    try {
      await ctx.nativeHosts?.stop();
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  }
});

describe('R5(a) & R5(b) second-session endpoints and worktree isolation', () => {
  it.each(['settled', 'still running', 'separate hold', 'missing proof', 'changed record', 'edit to review', 'review to edit'] as const)('D63: back-to-back worker turns keep the folder held until both dispatches end (%s)', async phase => {
    const repoDir = makeTempDir('la-adjacent-');
    const { ctx } = await setupApp({ agentsSqlite: true, repoDir });
    const managed = ctx.agents.managed!, store = ctx.orchestration.store;
    const db = ctx.nativeHosts!.persistence!.db, sql = db.rawDb;
    const id = 'c'.repeat(32), exec = deterministicLegacyExecId(id), at = new Date().toISOString();
    const session: ManagedSession = {
      id, key: 'claude:' + id, provider: 'claude', kind: 'managed', version: 1, projectId: 'proj-r5-git',
      title: 'Two worker turns', createdBy: 'user', cwd: repoDir, config: defaultConfig({ accessContract: ACCESS_CONTRACT,
        ...(phase === 'review to edit' ? { role: 'review', policy: 'review' } : {}) }), configVersion: 1,
      binding: { executor: 'owned-process', writer: 'unknown', nativeId: 'worker-native' }, execution: 'idle', connection: 'disconnected',
      createdAt: at, updatedAt: at, outcome: 'unreviewed',
    };
    store.mutate(s => { s.managed.sessions.push(session); });
    const custody = () => sql.prepare('SELECT custody_state FROM execution_sessions WHERE id=?').get(exec)?.custody_state;
    const endDispatch = (actionId: string) => sql.prepare(`UPDATE dispatches SET result_state='succeeded',
      execution_state='execution_ended', resource_state='resources_released' WHERE id=?`).run(actionId);
    for (const actionId of ['one', 'two']) {
      const generation = 'generation-' + actionId;
      sql.prepare(`INSERT INTO dispatches(id,agent_id,execution_session_id,operation_id,attempt,result_state,
        execution_state,resource_state,created_at,updated_at)
        VALUES(?,?,?,?,1,'pending','running','held',?,?)`).run(actionId, canonicalManagedAgentId(id), exec, actionId, at, at);
      managed.custody.reserve(store.state.managed.sessions.find(s => s.id === id)!, actionId, generation);
      store.mutate(s => {
        const live = s.managed.sessions.find(x => x.id === id)!;
        live.execution = 'starting'; live.binding.generation = generation; live.binding.writer = 'os'; live.activeAction = actionId;
        if (phase === 'changed record' && actionId === 'two') s.managed.actions.find(x => x.id === 'one')!.custody!.createdAt = 'changed';
        s.managed.actions.push({ id: actionId, sessionId: id, key: actionId, digest: actionId, kind: 'send', generation,
          delivery: 'acknowledged', stage: 'acknowledged', createdAt: at, updatedAt: at });
      });
      expect(custody()).toBe('uncertain');
      managed.custody.submitted(id, actionId);
      managed.custody.outcome(id, actionId, { state: 'finished' });
      store.mutate(s => {
        const live = s.managed.sessions.find(x => x.id === id)!, action = s.managed.actions.find(x => x.id === actionId)!;
        live.execution = 'finished'; live.activeAction = undefined;
        action.stage = 'terminal'; action.terminalResult = { state: 'finished' };
      });
      expect(custody()).toBe('uncertain');
      managed.custody.exited(id, actionId, true);
      if (actionId === 'two') endDispatch(actionId);
      store.mutate(s => {
        const live = s.managed.sessions.find(x => x.id === id)!;
        live.exitConfirmedFor = phase === 'missing proof' && actionId === 'one' ? 'unmatched' : actionId;
        live.binding.writer = 'unknown';
        s.managed.actions.find(x => x.id === actionId)!.custody = structuredClone(managed.custody.get(id)!);
      });
      if (actionId === 'one') {
        expect(custody()).toBe('uncertain');
        if (phase === 'separate hold') new AgentRegistry(db).transitionSession(exec, { custodyState: 'uncertain' });
        if (phase === 'edit to review' || phase === 'review to edit') {
          store.mutate(s => {
            const live = s.managed.sessions.find(x => x.id === id)!;
            live.config.role = phase === 'edit to review' ? 'review' : 'edit';
            live.config.policy = live.config.role === 'review' ? 'review' : 'workspace';
            live.configVersion++;
          });
          expect(custody()).toBe('uncertain');
        }
        // The SQL dispatch settles without another managed save before the next reservation.
        if (phase !== 'still running') endDispatch(actionId);
      }
    }
    expect(custody()).toBe(['settled', 'edit to review', 'review to edit'].includes(phase) ? 'released' : 'uncertain');
    if (phase === 'still running') {
      endDispatch('one');
      store.mutate(() => undefined);
      expect(custody()).toBe('released');
    }
  }, 45_000);

  it.each(['matched', 'restart', 'adopted', 'wrong action', 'wrong generation', 'independent hold', 'previous uncertainty', 'reserved'] as const)('a managed writer releases only its own projected hold after exit (%s)', async phase => {
    const repoDir = makeTempDir('la-projection-');
    const { ctx, root, nonGitDir } = await setupApp({ agentsSqlite: true, repoDir });
    const managed = ctx.agents.managed!, store = ctx.orchestration.store;
    const db = ctx.nativeHosts!.persistence!.db;
    const id = 'd'.repeat(32), actionId = 'projected-turn', generation = 'projected-generation', at = new Date().toISOString();
    const session: ManagedSession = {
      id, key: 'claude:' + id, provider: 'claude', kind: 'managed', version: 1, projectId: 'proj-r5-git',
      title: 'Projected writer', createdBy: 'user', cwd: repoDir, config: defaultConfig({ accessContract: ACCESS_CONTRACT }), configVersion: 1,
      binding: { executor: 'owned-process', writer: 'unknown', nativeId: 'local-test-native' }, execution: 'idle', connection: 'disconnected',
      createdAt: at, updatedAt: at, outcome: 'unreviewed',
    };
    const exec = deterministicLegacyExecId(id);
    const custody = () => (db.rawDb.prepare('SELECT custody_state FROM execution_sessions WHERE id=?').get(exec) as { custody_state: string }).custody_state;
    store.mutate(s => { s.managed.sessions.push(session); });
    const registry = new AgentRegistry(db);
    if (phase === 'reserved' || phase === 'previous uncertainty') registry.transitionSession(exec, { custodyState: 'reserved' });
    if (phase === 'previous uncertainty') registry.transitionSession(exec, { state: 'stopped', custodyState: 'uncertain' });
    if (phase === 'adopted') managed.custody.reserveWarm(session, actionId, generation);
    else managed.custody.reserve(session, actionId, generation);
    store.mutate(s => {
      const live = s.managed.sessions.find(x => x.id === id)!;
      live.execution = 'running'; live.binding.generation = generation; live.binding.writer = 'os'; live.activeAction = actionId;
      s.managed.actions.push({ id: actionId, sessionId: id, key: 'projection-request', digest: 'projection-test', kind: 'send', generation,
        delivery: 'acknowledged', stage: 'acknowledged', createdAt: at, updatedAt: at });
    });
    if (phase === 'adopted') managed.custody.adoptWarm(id, actionId, 'write');
    managed.custody.submitted(id, actionId);
    expect(custody()).toBe(phase === 'reserved' ? 'reserved' : 'uncertain');
    if (phase === 'independent hold') registry.transitionSession(exec, { custodyState: 'uncertain' });
    managed.custody.outcome(id, actionId, { state: 'finished' });
    store.mutate(s => {
      const live = s.managed.sessions.find(x => x.id === id)!, action = s.managed.actions.find(x => x.id === actionId)!;
      live.execution = 'finished'; live.activeAction = undefined;
      action.stage = 'terminal'; action.terminalResult = { state: 'finished' };
    });
    // A final message is not proof that the job exited.
    expect(custody()).toBe(phase === 'reserved' ? 'reserved' : 'uncertain');
    managed.custody.exited(id, actionId, true);
    if (phase === 'restart') {
      await ctx.nativeHosts?.stop();
      const next = await setupApp({ root, repoDir, nonGitDir, agentsSqlite: true });
      expect(next.ctx.nativeHosts!.persistence!.db.rawDb.prepare('SELECT custody_state FROM execution_sessions WHERE id=?').get(exec)).toMatchObject({ custody_state: 'released' });
      expect(next.ctx.orchestration.store.state.managed.actions.map(a => a.id)).toEqual([actionId]);
      return;
    }
    store.mutate(s => {
      const live = s.managed.sessions.find(x => x.id === id)!;
      live.exitConfirmedFor = phase === 'wrong action' ? 'other' : actionId;
      if (phase === 'wrong generation') live.binding.generation = 'other-generation';
      live.binding.writer = 'unknown';
    });
    expect(custody()).toBe(phase === 'matched' || phase === 'adopted' ? 'released' : phase === 'reserved' ? 'reserved' : 'uncertain');
  }, 45_000);

  it.each(['recovery', 'restart'] as const)('R-1 isolates one stale owner until exact managed release at %s, then cuts over safely', async phase => {
    const root = makeTempDir('la-hold-'), repoDir = makeTempDir('la-cwd-'), nonGitDir = makeTempDir('la-other-');
    const dataDir = path.join(root, 'data');
    const parent = 'a'.repeat(32), child = 'b'.repeat(32), good = 'c'.repeat(32);
    const owner = canonicalManagedAgentId(parent), actionId = 'r1-action', generation = 'r1-generation';
    const at = new Date().toISOString();
    const make = (id: string): ManagedSession => ({
      id, key: `claude:${id}`, provider: 'claude', kind: 'managed', version: 1, projectId: 'proj-r5-git',
      title: id, createdBy: 'user', cwd: repoDir, config: defaultConfig({ accessContract: ACCESS_CONTRACT }), configVersion: 1,
      binding: { executor: 'owned-process', writer: 'os' }, execution: 'idle', connection: 'disconnected',
      createdAt: at, updatedAt: at, outcome: 'unreviewed',
    });
    const live = { ...make(child), agentId: owner, parentSessionId: parent, execution: 'finished' as const };
    live.binding.generation = generation;
    const initial = new OrchestrationStore(dataDir);
    initial.mutate(state => {
      state.managed.sessions.push(make(parent), live, make(good));
      state.managed.actions.push({ id: actionId, key: 'r1-request', digest: 'r1-fixture', kind: 'send', generation, sessionId: child,
        delivery: 'acknowledged', stage: 'terminal', terminalResult: { state: 'finished' }, createdAt: at, updatedAt: at });
    });
    // A prior writer imported the in-flight child under its derived identity.
    // Use the real custody journal throughout, without resetting a row by hand.
    const custody = new RuntimeCustody(initial.dir, initial.state.managed);
    custody.reserve(live, actionId, generation);
    custody.submitted(child, actionId);
    const db = LatticeDb.open(dataDir);
    try {
      upsertSingleShadowManagedSession(db, { ...live, agentId: undefined, parentSessionId: undefined,
        activeAction: actionId, execution: 'running', updatedAt: new Date().toISOString() });
    } finally { db.close(); }
    custody.outcome(child, actionId, { state: 'finished' });
    if (phase === 'restart') custody.exited(child, actionId, true);

    const setup = { root, repoDir, nonGitDir, agentsSqlite: true };
    const first = await setupApp(setup);
    const managed = first.ctx.agents.managed!, store = first.ctx.orchestration.store;
    const registry = first.ctx.nativeHosts!.persistence!.db;
    const mapping = () => registry.rawDb.prepare('SELECT agent_id, custody_state FROM execution_sessions WHERE id=?').get(deterministicLegacyExecId(child));
    expect(store.readOnlyReason).toBeFalsy();
    expect(store.getAuthoritySummary().authoritativeStore).toBe('legacy-json');
    if (phase === 'recovery') {
      expect((await first.req('GET', '/api/managed/storage-status')).json.storage.identityHolds).toEqual([child]);
      expect(mapping()).toEqual({ agent_id: canonicalManagedAgentId(child), custody_state: 'uncertain' });
      await expect(managed.send(child, { idempotencyKey: 'r1-refused', text: 'Do not send' })).rejects.toThrow(/unresolved ownership/);
      await expect(managed.warmUp(child)).resolves.toMatchObject({ state: 'cold', reason: expect.stringMatching(/ownership/) });
      expect(() => managed.withdraw(child, new Set())).toThrow(/ownership/);
      await expect(managed.rename(child, 'Refused')).rejects.toThrow(/ownership/);
      expect((await first.req('POST', `/api/managed/sessions/${child}/second-session`,
        { idempotencyKey: 'r1-refuse-second-session', trustRuntime: true })).status).toBe(409);
      await managed.rename(good, 'Other work saved');
      const pending = managed.custody.get(child)!;
      await managed.inspectCustody(child, actionId, pending.revision);
      expect(store.identityHolds).toEqual([child]);
      managed.custody.exited(child, actionId, true);
      await managed.inspectCustody(child, actionId, managed.custody.get(child)!.revision);
    }
    expect(store.identityHolds).toEqual([]);
    expect(mapping()).toEqual({ agent_id: owner, custody_state: 'released' });
    expect(store.state.managed.actions.map(a => a.id)).toEqual([actionId]);
    await managed.rename(child, 'Recovered');
    await first.ctx.nativeHosts?.stop();
    const next = await setupApp(setup);
    expect(next.ctx.orchestration.store.getAuthoritySummary().authoritativeStore).toBe('sqlite');
    expect(next.ctx.orchestration.store.identityHolds).toEqual([]);
    expect(next.ctx.agents.managed!.get(child).title).toBe('Recovered');
    if (phase === 'recovery') expect(next.ctx.agents.managed!.get(good).title).toBe('Other work saved');
    expect(next.ctx.orchestration.store.state.managed.actions.map(a => a.id)).toEqual([actionId]);
  }, 45_000);

  it.skipIf(!GIT)('creates an isolated second session under the same persistent agentId with distinct git worktree, independent context/config/history, and SQLite execution_sessions parity', async () => {
    const { ctx, req, repoDir } = await setupApp({ shadowDb: true });

    // 1. Create source session A via the real HTTP route.
    const createdA = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'r5-session-a-create-001',
      provider: 'claude',
      title: 'Persistent Builder',
      projectId: 'proj-r5-git',
      config: defaultConfig(),
    });
    expect(createdA.status).toBe(200);
    const sessionA = createdA.json as ManagedSession;
    const expectedAgentId = canonicalManagedAgentId(sessionA.id);

    // 2. Start second session B via POST /api/managed/sessions/:id/second-session.
    const startedB = await req('POST', `/api/managed/sessions/${sessionA.id}/second-session`, {
      idempotencyKey: 'r5-session-b-second-001',
      trustRuntime: true,
      title: 'Persistent Builder · Bugfix',
      config: { effort: 'high' },
    });
    expect(startedB.status).toBe(200);
    expect(startedB.json.agentId).toBe(expectedAgentId);
    expect(startedB.json.activeCount).toBe(2);
    expect(startedB.json.activeSessions).toHaveLength(2);

    const sessionB = startedB.json.session as ManagedSession;
    expect(sessionB.id).not.toBe(sessionA.id);
    expect(sessionB.agentId).toBe(expectedAgentId);
    expect(sessionB.parentSessionId).toBe(sessionA.id);
    expect(sessionB.provider).toBe(sessionA.provider);
    expect(sessionB.projectId).toBe(sessionA.projectId);
    expect(sessionB.binding.nativeId).toBeUndefined();
    expect(sessionB.context).toBeUndefined();
    expect(sessionB.config.effort).toBe('high');

    // Distinct on-disk git worktree cwd.
    const worktreePath = startedB.json.worktreePath as string;
    expect(worktreePath).toBe(sessionB.cwd);
    expect(path.resolve(worktreePath).toLowerCase()).not.toBe(path.resolve(sessionA.cwd).toLowerCase());
    expect(path.resolve(worktreePath).toLowerCase()).not.toBe(path.resolve(repoDir).toLowerCase());
    expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(worktreePath, 'README.md'))).toBe(true);

    // 3. Idempotent retry with same idempotencyKey before mutating config returns the same session without creating a third one.
    const replay = await req('POST', `/api/managed/sessions/${sessionA.id}/second-session`, {
      idempotencyKey: 'r5-session-b-second-001',
      trustRuntime: true,
      title: 'Persistent Builder · Bugfix',
      config: { effort: 'high' },
    });
    expect(replay.status).toBe(200);
    expect(replay.json.session.id).toBe(sessionB.id);
    expect(replay.json.activeCount).toBe(2);

    // 4. GET /api/managed/agents/:agentId/sessions returns both active sessions.
    const listed = await req('GET', `/api/managed/agents/${expectedAgentId}/sessions`);
    expect(listed.status).toBe(200);
    expect(listed.json.agentId).toBe(expectedAgentId);
    expect(listed.json.activeCount).toBe(2);
    expect(listed.json.sessions.map((s: { id: string }) => s.id).sort()).toEqual([sessionA.id, sessionB.id].sort());

    // 5. Independent context, config, and history: mutating B leaves A completely untouched!
    const cfgB = await req('POST', `/api/managed/sessions/${sessionB.id}/config`, {
      revision: sessionB.configVersion,
      config: defaultConfig({ effort: 'low', policy: 'review', role: 'review' }),
    });
    expect(cfgB.status).toBe(200);

    const ctxB = await req('POST', `/api/managed/sessions/${sessionB.id}/context`, {
      refs: [],
      instructions: 'Only for session B bugfix branch',
    });
    expect(ctxB.status).toBe(200);

    const snapA = await req('GET', `/api/managed/sessions/${sessionA.id}`);
    const snapB = await req('GET', `/api/managed/sessions/${sessionB.id}`);
    expect(snapA.status).toBe(200);
    expect(snapB.status).toBe(200);
    expect(snapA.json.session.config.effort).toBe('medium');
    expect(snapA.json.session.config.policy).toBe('workspace');
    expect(snapA.json.session.context).toBeUndefined();
    expect(snapB.json.session.config.effort).toBe('low');
    expect(snapB.json.session.config.policy).toBe('review');
    expect(snapB.json.session.context?.text).toContain('Only for session B bugfix branch');
    expect(snapB.json.actions).toEqual([]);
    expect(snapB.json.events).toEqual([]);

    // 6. SQLite AgentRegistry records both execution_sessions under the SAME persistent agentId with distinct cwds.
    const db = ctx.nativeHosts!.persistence!.db;
    const registry = new AgentRegistry(db);
    const agentSessions = registry.listSessionsForAgent(expectedAgentId);
    expect(agentSessions.length).toBe(2);
    expect(agentSessions.map((s) => s.id).sort()).toEqual(
      [deterministicLegacyExecId(sessionA.id), deterministicLegacyExecId(sessionB.id)].sort(),
    );
    const execB = agentSessions.find((s) => s.id === deterministicLegacyExecId(sessionB.id))!;
    expect(execB.agentId).toBe(expectedAgentId);
    expect(path.resolve(execB.cwd).toLowerCase()).toBe(path.resolve(worktreePath).toLowerCase());
    expect(execB.worktreeId).toBeTruthy();
  });

  it.skipIf(!GIT)('refuses missing approval/trustRuntime, missing project, non-git project, blocked work location, archived source, and missing source cleanly', async () => {
    const { ctx, req } = await setupApp();

    // Missing source -> 404
    const missing = await req('POST', `/api/managed/sessions/${'a'.repeat(32)}/second-session`, {
      idempotencyKey: 'r5-missing-source-001',
      trustRuntime: true,
    });
    expect(missing.status).toBe(404);

    // Create source with valid git project
    const createdGit = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'r5-refuse-git-src-001',
      provider: 'claude',
      title: 'Guarded Agent',
      projectId: 'proj-r5-git',
      config: defaultConfig(),
    });
    expect(createdGit.status).toBe(200);
    const gitSess = createdGit.json as ManagedSession;

    // trustRuntime: false -> 403 NOT_APPROVED
    const notApproved = await req('POST', `/api/managed/sessions/${gitSess.id}/second-session`, {
      idempotencyKey: 'r5-not-approved-001',
      trustRuntime: false,
    });
    expect(notApproved.status).toBe(403);
    expect(notApproved.json.code).toBe('NOT_APPROVED');

    // Missing approval header -> 403 FORBIDDEN
    const noApprovalHeader = await req(
      'POST',
      `/api/managed/sessions/${gitSess.id}/second-session`,
      { idempotencyKey: 'r5-no-header-001', trustRuntime: true },
      { 'x-agentic-os-approval': '' },
    );
    expect(noApprovalHeader.status).toBe(403);

    // Missing project binding -> 400 BAD_REQUEST
    const createdNoProj = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'r5-no-proj-src-001',
      provider: 'claude',
      title: 'Unbound Agent',
      config: defaultConfig(),
    });
    expect(createdNoProj.status).toBe(200);
    const noProjRes = await req('POST', `/api/managed/sessions/${createdNoProj.json.id}/second-session`, {
      idempotencyKey: 'r5-no-proj-second-001',
      trustRuntime: true,
    });
    expect(noProjRes.status).toBe(400);

    // Non-git project -> 400 BAD_REQUEST
    const createdNonGit = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'r5-nongit-src-001',
      provider: 'claude',
      title: 'Non-Git Agent',
      projectId: 'proj-r5-nongit',
      config: defaultConfig(),
    });
    expect(createdNonGit.status).toBe(200);
    const nonGitRes = await req('POST', `/api/managed/sessions/${createdNonGit.json.id}/second-session`, {
      idempotencyKey: 'r5-nongit-second-001',
      trustRuntime: true,
    });
    expect(nonGitRes.status).toBe(400);

    // Blocked work location -> 403 FORBIDDEN
    const targetBlocked = ctx.agents.managed!.get(gitSess.id);
    const origProjectId = targetBlocked.projectId;
    targetBlocked.projectId = 'proj-r5-blocked';
    const blockedRes = await req('POST', `/api/managed/sessions/${gitSess.id}/second-session`, {
      idempotencyKey: 'r5-blocked-loc-001',
      trustRuntime: true,
    });
    expect(blockedRes.status).toBe(403);
    targetBlocked.projectId = origProjectId;

    // Archived source -> 400 BAD_REQUEST
    const archRes = await req('POST', `/api/managed/sessions/${gitSess.id}/archive`, {});
    expect(archRes.status).toBe(200);
    const fromArchived = await req('POST', `/api/managed/sessions/${gitSess.id}/second-session`, {
      idempotencyKey: 'r5-archived-src-001',
      trustRuntime: true,
    });
    expect(fromArchived.status).toBe(400);
  });

  it.skipIf(!GIT)('fails closed with 409 CONFLICT on any worktree path collision and rejects extra fields under strict Zod', async () => {
    const { ctx, req } = await setupApp();

    const created = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'r5-collision-src-001',
      provider: 'claude',
      title: 'Collision Guard Agent',
      projectId: 'proj-r5-git',
      config: defaultConfig(),
    });
    expect(created.status).toBe(200);
    const source = created.json as ManagedSession;

    // Extra unknown field -> strict Zod 400 BAD_REQUEST
    const extraField = await req('POST', `/api/managed/sessions/${source.id}/second-session`, {
      idempotencyKey: 'r5-strict-zod-001',
      trustRuntime: true,
      unexpectedField: 'nope',
    });
    expect(extraField.status).toBe(400);

    // Simulate a worktree allocator returning the source session's cwd -> fails closed 409 CONFLICT!
    const origEnsure = ctx.worktrees!.ensure.bind(ctx.worktrees!);
    ctx.worktrees!.ensure = async () => ({
      path: source.cwd,
      cwd: source.cwd,
      branch: 'agentic-os/colliding/branch',
      base: 'deadbeef',
      baseAt: new Date().toISOString(),
      repoTop: source.cwd,
      rel: '',
    });
    try {
      const collided = await req('POST', `/api/managed/sessions/${source.id}/second-session`, {
        idempotencyKey: 'r5-collision-fail-001',
        trustRuntime: true,
      });
      expect(collided.status).toBe(409);
      expect(collided.json.code).toBe('CONFLICT');
    } finally {
      ctx.worktrees!.ensure = origEnsure;
    }
  });

  it.skipIf(!GIT)('R5(a): never auto-merges two separate agents even with identical titles, provider, and project', async () => {
    const { ctx, req } = await setupApp({ shadowDb: true });

    const s1 = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'r5a-dup-agent-one-001',
      provider: 'claude',
      title: 'Duplicate Candidate Agent',
      projectId: 'proj-r5-git',
      config: defaultConfig(),
    });
    const s2 = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'r5a-dup-agent-two-001',
      provider: 'claude',
      title: 'Duplicate Candidate Agent',
      projectId: 'proj-r5-git',
      config: defaultConfig(),
    });
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);

    const id1 = canonicalManagedAgentId(s1.json.id);
    const id2 = canonicalManagedAgentId(s2.json.id);
    expect(id1).not.toBe(id2);

    const list1 = await req('GET', `/api/managed/agents/${id1}/sessions`);
    const list2 = await req('GET', `/api/managed/agents/${id2}/sessions`);
    expect(list1.json.activeCount).toBe(1);
    expect(list1.json.sessions[0].id).toBe(s1.json.id);
    expect(list2.json.activeCount).toBe(1);
    expect(list2.json.sessions[0].id).toBe(s2.json.id);

    // Starting a second session on agent 1 keeps agent 2 strictly separate in both API and SQLite!
    const second1 = await req('POST', `/api/managed/sessions/${s1.json.id}/second-session`, {
      idempotencyKey: 'r5a-second-on-one-001',
      trustRuntime: true,
    });
    expect(second1.status).toBe(200);
    expect(second1.json.agentId).toBe(id1);
    expect(second1.json.activeCount).toBe(2);

    const list2After = await req('GET', `/api/managed/agents/${id2}/sessions`);
    expect(list2After.json.activeCount).toBe(1);
    expect(list2After.json.sessions[0].id).toBe(s2.json.id);

    const db = ctx.nativeHosts!.persistence!.db;
    const registry = new AgentRegistry(db);
    expect(registry.listSessionsForAgent(id1)).toHaveLength(2);
    expect(registry.listSessionsForAgent(id2)).toHaveLength(1);
  });

  it.skipIf(!GIT)('A1 + R5(b) seam: agentsSqlite ON binds second session execution_sessions row to session.agentId and preserves agentId/parentSessionId/title across SQLite reload and rollback export', async () => {
    const first = await setupApp({ agentsSqlite: true });
    const { root, repoDir, nonGitDir } = first;

    // 1. Create primary session A under authoritative SQLite.
    const createdA = await first.req('POST', '/api/managed/sessions', {
      idempotencyKey: 'a1-r5-seam-a-001',
      provider: 'claude',
      title: 'Authoritative Primary',
      projectId: 'proj-r5-git',
      config: defaultConfig(),
    });
    expect(createdA.status).toBe(200);
    const sessionA = createdA.json as ManagedSession;
    const expectedAgentId = canonicalManagedAgentId(sessionA.id);

    // 2. Start second session B under authoritative SQLite.
    const startedB = await first.req('POST', `/api/managed/sessions/${sessionA.id}/second-session`, {
      idempotencyKey: 'a1-r5-seam-b-001',
      trustRuntime: true,
      title: 'Authoritative Primary · Worktree 2',
      config: { effort: 'high' },
    });
    expect(startedB.status).toBe(200);
    const sessionB = startedB.json.session as ManagedSession;
    expect(sessionB.agentId).toBe(expectedAgentId);
    expect(sessionB.parentSessionId).toBe(sessionA.id);

    // Mutate session B config so OrchestrationStore.save() runs saveOrchestrationStateToSqlite() AFTER creation!
    const cfgB = await first.req('POST', `/api/managed/sessions/${sessionB.id}/config`, {
      revision: sessionB.configVersion,
      config: defaultConfig({ effort: 'low', policy: 'review', role: 'review' }),
    });
    expect(cfgB.status).toBe(200);

    // Verify SQLite execution_sessions binds B to expectedAgentId (NOT canonicalManagedAgentId(B.id))
    // and primary agent's displayName was NOT overwritten by session B's title, with zero duplicate agent rows!
    const db = first.ctx.nativeHosts!.persistence!.db;
    const registry = new AgentRegistry(db);
    expect(registry.listAgents()).toHaveLength(1);
    expect(registry.getAgent(expectedAgentId)?.displayName).toBe('Authoritative Primary');
    expect(registry.getAgent(canonicalManagedAgentId(sessionB.id))).toBeUndefined();
    const sessionsInDb = registry.listSessionsForAgent(expectedAgentId);
    expect(sessionsInDb).toHaveLength(2);
    const execB = sessionsInDb.find((s) => s.id === deterministicLegacyExecId(sessionB.id))!;
    expect(execB.agentId).toBe(expectedAgentId);
    expect(execB.worktreeId).toBeTruthy();

    await first.ctx.nativeHosts?.stop();

    // 3. Restart with agentsSqlite ON -> verify reload from SQLite preserves agentId, parentSessionId, title, distinct cwd.
    const reloadedOn = await setupApp({ root, repoDir, nonGitDir, agentsSqlite: true });
    const listedOn = await reloadedOn.req('GET', `/api/managed/agents/${expectedAgentId}/sessions`);
    expect(listedOn.status).toBe(200);
    expect(listedOn.json.activeCount).toBe(2);
    const snapBOn = await reloadedOn.req('GET', `/api/managed/sessions/${sessionB.id}`);
    expect(snapBOn.status).toBe(200);
    expect(snapBOn.json.session.agentId).toBe(expectedAgentId);
    expect(snapBOn.json.session.parentSessionId).toBe(sessionA.id);
    expect(snapBOn.json.session.title).toBe('Authoritative Primary · Worktree 2');
    expect(snapBOn.json.session.config.effort).toBe('low');
    await reloadedOn.ctx.nativeHosts?.stop();

    // 4. Restart with agentsSqlite OFF -> refused-rollback -> POST /api/managed/export-sqlite -> verify JSON parity!
    const rollbackOff = await setupApp({ root, repoDir, nonGitDir, shadowDb: false, agentsSqlite: false });
    const statusOff = await rollbackOff.req('GET', '/api/managed/storage-status');
    expect(statusOff.status).toBe(200);
    expect(statusOff.json.storage.authoritativeStore).toBe('refused-rollback');
    expect(statusOff.json.storage.canExport).toBe(true);

    const exported = await rollbackOff.req('POST', '/api/managed/export-sqlite', { liveRollback: true });
    expect(exported.status).toBe(200);
    expect(exported.json.ok).toBe(true);
    expect(exported.json.reloaded).toBe(true);
    expect(exported.json.storage.authoritativeStore).toBe('legacy-json');

    const snapBExported = await rollbackOff.req('GET', `/api/managed/sessions/${sessionB.id}`);
    expect(snapBExported.status).toBe(200);
    expect(snapBExported.json.session.agentId).toBe(expectedAgentId);
    expect(snapBExported.json.session.parentSessionId).toBe(sessionA.id);
    expect(snapBExported.json.session.title).toBe('Authoritative Primary · Worktree 2');
    expect(snapBExported.json.session.config.effort).toBe('low');
    expect(path.resolve(snapBExported.json.session.cwd).toLowerCase()).toBe(path.resolve(sessionB.cwd).toLowerCase());

    const listedAfterExport = await rollbackOff.req('GET', `/api/managed/agents/${expectedAgentId}/sessions`);
    expect(listedAfterExport.status).toBe(200);
    expect(listedAfterExport.json.activeCount).toBe(2);
  });

  it.skipIf(!GIT)('Orion O-7: rejects config scope widening (policy, access, network, approvals, tools, grants, domains, mcp, mcpRead) with 403 FORBIDDEN and 0 worktrees allocated while allowing equal-or-narrower scope and model/effort', async () => {
    const { ctx, req, root } = await setupApp();
    const worktreesRoot = path.join(root, 'worktrees');

    const created = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'o7-widen-src-001',
      provider: 'claude',
      title: 'Narrow Reviewer',
      projectId: 'proj-r5-git',
      config: defaultConfig({
        policy: 'review',
        role: 'review',
        access: 'restricted',
        network: 'off',
        approvals: 'ask',
      }),
    });
    expect(created.status).toBe(200);
    const source = created.json as ManagedSession;

    let ensureCalls = 0;
    const origEnsure = ctx.worktrees!.ensure.bind(ctx.worktrees!);
    ctx.worktrees!.ensure = async (input, opts) => {
      ensureCalls += 1;
      return origEnsure(input, opts);
    };

    const wideningPayloads: Array<{ label: string; config: Record<string, unknown> }> = [
      { label: 'policy review -> workspace', config: { policy: 'workspace' } },
      { label: 'access restricted -> standard', config: { access: 'standard' } },
      { label: 'network off -> on', config: { network: 'on' } },
      { label: 'network off -> ask', config: { network: 'ask' } },
      { label: 'approvals ask -> trusted', config: { approvals: 'trusted' } },
      { label: 'approvals ask -> scoped', config: { approvals: 'scoped' } },
      { label: 'adding tools', config: { tools: ['git'] } },
      { label: 'adding grants', config: { grants: ['subagents'] } },
      { label: 'adding domains', config: { domains: ['example.com'] } },
      { label: 'adding mcp', config: { mcp: ['github'] } },
      { label: 'adding mcpRead', config: { mcpRead: ['docs'] } },
    ];

    try {
      for (let i = 0; i < wideningPayloads.length; i++) {
        const tc = wideningPayloads[i]!;
        const res = await req('POST', `/api/managed/sessions/${source.id}/second-session`, {
          idempotencyKey: `o7-widen-case-${String(i).padStart(3, '0')}`,
          trustRuntime: true,
          config: tc.config,
        });
        expect(res.status, tc.label).toBe(403);
        expect(res.json.code, tc.label).toBe('FORBIDDEN');
      }
      expect(ensureCalls).toBe(0);
      expect(fs.existsSync(worktreesRoot)).toBe(false);

      // Equal-or-narrower scope plus model/effort selection MUST succeed.
      const allowed = await req('POST', `/api/managed/sessions/${source.id}/second-session`, {
        idempotencyKey: 'o7-allowed-narrow-001',
        trustRuntime: true,
        config: { policy: 'review', effort: 'high', model: 'claude-fixture-model-alt' },
      });
      expect(allowed.status).toBe(200);
      expect(allowed.json.session.config.effort).toBe('high');
      expect(allowed.json.session.config.model).toBe('claude-fixture-model-alt');
      expect(ensureCalls).toBe(1);
    } finally {
      ctx.worktrees!.ensure = origEnsure;
    }
  });

  it.skipIf(!GIT)('Orion O-7: preflight fails with UNAVAILABLE on readOnly orchestration store with 0 worktrees allocated', async () => {
    const { ctx, req, root } = await setupApp();
    const worktreesRoot = path.join(root, 'worktrees');

    const created = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'o7-readonly-src-001',
      provider: 'claude',
      title: 'ReadOnly Guard Agent',
      projectId: 'proj-r5-git',
      config: defaultConfig(),
    });
    expect(created.status).toBe(200);
    const source = created.json as ManagedSession;

    let ensureCalls = 0;
    const origEnsure = ctx.worktrees!.ensure.bind(ctx.worktrees!);
    ctx.worktrees!.ensure = async (input, opts) => {
      ensureCalls += 1;
      return origEnsure(input, opts);
    };

    // Fence orchestration store as readOnly.
    ctx.orchestration.store.readOnly = true;
    ctx.orchestration.store.readOnlyReason = 'Synthetic readOnly fence for O-7 preflight test.';
    try {
      const res = await req('POST', `/api/managed/sessions/${source.id}/second-session`, {
        idempotencyKey: 'o7-readonly-fail-001',
        trustRuntime: true,
      });
      expect(res.status).toBe(503);
      expect(res.json.code).toBe('UNAVAILABLE');
      expect(ensureCalls).toBe(0);
      expect(fs.existsSync(worktreesRoot)).toBe(false);
    } finally {
      ctx.orchestration.store.readOnly = false;
      ctx.worktrees!.ensure = origEnsure;
    }
  });

  it.skipIf(!GIT)('Orion O-7: post-ensure managed.create failure cleans up the newly allocated worktree and reports cleanup status honestly', async () => {
    const { ctx, req, root } = await setupApp();

    const created = await req('POST', '/api/managed/sessions', {
      idempotencyKey: 'o7-cleanup-src-001',
      provider: 'claude',
      title: 'Cleanup Guard Agent',
      projectId: 'proj-r5-git',
      config: defaultConfig(),
    });
    expect(created.status).toBe(200);
    const source = created.json as ManagedSession;

    let allocatedPath = '';
    const origEnsure = ctx.worktrees!.ensure.bind(ctx.worktrees!);
    ctx.worktrees!.ensure = async (input, opts) => {
      const wt = await origEnsure(input, opts);
      allocatedPath = wt.path;
      return wt;
    };

    const managed = ctx.agents.managed!;
    const origCreate = managed.create.bind(managed);
    managed.create = () => {
      throw Object.assign(new Error('Synthetic post-ensure create failure.'), { code: 'UNAVAILABLE' });
    };

    try {
      const res = await req('POST', `/api/managed/sessions/${source.id}/second-session`, {
        idempotencyKey: 'o7-post-ensure-fail-001',
        trustRuntime: true,
      });
      expect(res.status).toBe(503);
      expect(res.json.code).toBe('UNAVAILABLE');
      expect(allocatedPath).toBeTruthy();
      // the worktree was made in this test's own folder, not the user's %LOCALAPPDATA% (2026-12-10)
      expect(path.resolve(allocatedPath).toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep)).toBe(true);
      expect(fs.existsSync(allocatedPath)).toBe(false);
      expect(res.json.error).toMatch(/Nothing was created/i);
    } finally {
      managed.create = origCreate;
      ctx.worktrees!.ensure = origEnsure;
    }

    // When cleanup cannot be confirmed (discard returns 'kept'), error states plainly that cleanup
    // could not be confirmed and MUST NOT falsely claim "Nothing was created."
    const origDiscard = ctx.worktrees!.discard.bind(ctx.worktrees!);
    let leakedPath = '';
    ctx.worktrees!.ensure = async (input, opts) => {
      const wt = await origEnsure(input, opts);
      leakedPath = wt.path;
      return wt;
    };
    ctx.worktrees!.discard = async () => ({ outcome: 'kept', detail: 'simulated open handle' });
    managed.create = () => {
      throw Object.assign(new Error('Synthetic unconfirmed cleanup failure.'), { code: 'UNAVAILABLE' });
    };
    try {
      const res = await req('POST', `/api/managed/sessions/${source.id}/second-session`, {
        idempotencyKey: 'o7-post-ensure-unconfirmed-001',
        trustRuntime: true,
      });
      expect(res.status).toBe(503);
      expect(res.json.code).toBe('UNAVAILABLE');
      expect(res.json.error).toMatch(/cleanup could not be confirmed/i);
      expect(res.json.error).not.toMatch(/Nothing was created/i);
    } finally {
      managed.create = origCreate;
      ctx.worktrees!.ensure = origEnsure;
      ctx.worktrees!.discard = origDiscard;
      if (leakedPath) {
        try { fs.rmSync(leakedPath, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }

    // Direct unit checks for assertNoConfigWidening on alias/broader values.
    const narrowBase = defaultConfig({ policy: 'review', access: 'restricted', network: 'off', approvals: 'ask' });
    expect(() => assertNoConfigWidening(narrowBase, { access: 'full' as unknown as ManagedConfig['access'] })).toThrow(/widen access/i);
    expect(() => assertNoConfigWidening(narrowBase, { network: 'allowlist' as unknown as ManagedConfig['network'] })).toThrow(/widen network/i);
    expect(() => assertNoConfigWidening(narrowBase, { approvals: 'never' as unknown as ManagedConfig['approvals'] })).toThrow(/weaken approvals/i);
    expect(() => assertNoConfigWidening(
      defaultConfig({ network: 'allowlist' as unknown as ManagedConfig['network'] }),
      { network: 'on' },
    )).toThrow(/widen network/i);
  });
});
