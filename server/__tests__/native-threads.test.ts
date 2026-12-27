import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { call, ownerAct, testApp, tmpDir } from './helpers.js';
import { loadReadOnlySqlite } from '../agents/native-worktree.js';
import { clearAntigravityCache } from '../agents/antigravity-index.js';
import { clearGrokCache } from '../agents/grok-index.js';
import { AgentService } from '../agents/service.js';

const agId = (n: number) => `bbbbbbbb-2222-4222-8222-${String(n).padStart(12, '0')}`;
const grokId = (n: number) => `01a20388-b4b0-7fc0-be5c-${String(n).padStart(12, '0')}`;
const cursorId = (n: number) => `dddddddd-4444-4444-8444-${String(n).padStart(12, '0')}`;

function writeAgDb(root: string, rows: Array<{ id: string; title: string; modified: string; uris: string[]; status?: string; source?: string }>): void {
  fs.mkdirSync(root, { recursive: true });
  const sqlite = loadReadOnlySqlite()!;
  const db = new sqlite.DatabaseSync(path.join(root, 'conversation_summaries.db'));
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL DEFAULT "[]",
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL DEFAULT "0001-01-01 00:00:00+00:00",
        app_data_dir text NOT NULL DEFAULT ""
      );
    `);
    const ins = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, 6, ?, ?, ?, ?, '', 0, 0, ?, 'antigravity')");
    for (const r of rows) {
      ins.run(r.id, r.title, r.modified, JSON.stringify(r.uris), r.status ?? 'CASCADE_RUN_STATUS_IDLE', r.source ?? '', r.modified);
    }
  } finally {
    db.close();
  }
}

function writeGrokFixture(root: string, cwd: string, id: string, title: string, nowIso: string, lines: unknown[]): void {
  const dir = path.join(root, encodeURIComponent(cwd), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    info: { id, cwd },
    generated_title: title,
    created_at: nowIso,
    updated_at: nowIso,
    last_active_at: nowIso,
    current_model_id: 'grok-4.7',
    reasoning_effort: 'high',
    session_kind: 'headless',
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'chat_history.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
}

function writeCursorFixture(cursorUser: string, wsId: string, cwd: string, id: string, title: string, nowMs: number): void {
  const globalDir = path.join(cursorUser, 'globalStorage');
  const wsDir = path.join(cursorUser, 'workspaceStorage', wsId);
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'workspace.json'), JSON.stringify({ folder: `file:///${cwd.replace(/\\/g, '/')}` }), 'utf8');
  const sqlite = loadReadOnlySqlite()!;
  const db = new sqlite.DatabaseSync(path.join(globalDir, 'state.vscdb'));
  try {
    db.exec(`
      CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
      CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, subagentTypeName TEXT, value TEXT);
      CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
    `);
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursorAuth/accessToken', 'CURSOR_AUTH_SENTINEL');
    db.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?, 0, 0, \'\', ?)').run(
      id, wsId, nowMs, nowMs, JSON.stringify({ composerId: id, name: title, unifiedMode: 'agent', modelConfig: { modelName: 'claude-4.5-sonnet' } }),
    );
    db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(
      `composerData:${id}`,
      JSON.stringify({ composerId: id, name: title, modelConfig: { modelName: 'claude-4.5-sonnet' }, fullConversationHeadersOnly: [{ bubbleId: 'b1', type: 1 }, { bubbleId: 'b2', type: 2 }] }),
    );
    db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(`bubbleId:${id}:b1`, JSON.stringify({ type: 1, text: 'Inspect Cursor thread', createdAt: nowMs }));
    db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(`bubbleId:${id}:b2`, JSON.stringify({ type: 2, text: 'Cursor thread readable', createdAt: nowMs + 1000 }));
  } finally {
    db.close();
  }
}

afterEach(() => {
  clearAntigravityCache();
  clearGrokCache();
});

describe('Native Antigravity, Grok and Cursor threads wired into AgentService and HTTP routes', () => {
  it('lists native Antigravity (worktree-matched), Grok and Cursor threads, serves transcripts, and refuses writes', async () => {
    const base = tmpDir('aos-native-wired-');
    const projectRoot = path.join(base, 'repo');
    const wtRoot = path.join(base, 'worktrees', 'repo', 'native_branch');
    fs.mkdirSync(path.join(projectRoot, '.git', 'worktrees', 'native_branch'), { recursive: true });
    fs.mkdirSync(wtRoot, { recursive: true });
    fs.writeFileSync(path.join(wtRoot, '.git'), `gitdir: ${path.join(projectRoot, '.git', 'worktrees', 'native_branch').replace(/\\/g, '/')}\n`, 'utf8');

    const agRoot = path.join(base, 'antigravity');
    const grokRoot = path.join(base, 'grok-sessions');
    const cursorUser = path.join(base, 'cursor-user');
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nowSql = nowIso.replace('T', ' ').replace('Z', '+00:00');
    writeAgDb(agRoot, [
      { id: agId(1), title: 'Desktop worktree thread', modified: nowSql, uris: [`file:///${wtRoot.replace(/\\/g, '/')}`], status: 'CASCADE_RUN_STATUS_RUNNING' },
      { id: agId(2), title: 'CLI thread without brain transcript', modified: nowSql, uris: [`file:///${projectRoot.replace(/\\/g, '/')}`], source: 'CORTEX_TRAJECTORY_SOURCE_CLI' },
    ]);
    const agTranscript = path.join(agRoot, 'brain', agId(1), '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(agTranscript), { recursive: true });
    fs.writeFileSync(agTranscript, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Check the worktree' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, model: 'gemini-4-neon-high', content: 'Worktree verified' }),
    ].join('\n') + '\n', 'utf8');

    writeGrokFixture(grokRoot, projectRoot, grokId(1), 'Grok CLI native session', nowIso, [
      { type: 'user', content: [{ type: 'text', text: 'Inspect native store' }] },
      { type: 'assistant', model_id: 'grok-4.7', reasoning_effort: 'high', content: 'Store looks clean' },
    ]);
    writeCursorFixture(cursorUser, 'ws_demo', projectRoot, cursorId(1), 'Cursor desktop native thread', nowMs);

    const { app, ctx } = testApp();
    const created = await call(app, 'POST', '/api/projects', { name: 'Demo Repo', rootPath: projectRoot });
    expect(created.status).toBe(201);
    const project = created.json as { id: string };
    // Rebind AgentService dirs cleanly on the test context using the same store and providers.
    const claudeDir = tmpDir('aos-native-claude-');
    const codexDir = tmpDir('aos-native-codex-');
    const wired = new AgentService(
      ctx,
      { claudeProjects: claudeDir, codexSessions: codexDir, antigravity: [agRoot], grokSessions: grokRoot },
      async () => [],
    );
    (ctx as { agents: AgentService }).agents = wired;

    const { agents } = await wired.list();
    const ag1 = agents.find((a) => a.key === `antigravity:${agId(1)}`);
    const ag2 = agents.find((a) => a.key === `antigravity:${agId(2)}`);
    const g1 = agents.find((a) => a.key === `grok:${grokId(1)}`);
    const c1 = agents.find((a) => a.key === `cursor:${cursorId(1)}`);

    expect(ag1).toMatchObject({
      provider: 'antigravity',
      title: 'Desktop worktree thread',
      projectId: project.id,
      origin: 'antigravity-desktop',
      state: 'working',
      stateSource: 'transcript',
      model: 'gemini-4-neon-high',
      send: [],
      canOpenTerminal: false,
    });
    expect(ag1!.sendBlockedReason).toContain('Importing it into the CLI copies its history.');
    expect(ag2).toMatchObject({
      provider: 'antigravity',
      title: 'CLI thread without brain transcript',
      projectId: project.id,
      origin: 'antigravity-cli',
      state: 'active',
      stateSource: 'file-activity',
      send: [],
      canOpenTerminal: false,
    });
    expect(g1).toMatchObject({
      provider: 'grok',
      title: 'Grok CLI native session',
      projectId: project.id,
      origin: 'grok-cli',
      state: 'active',
      stateSource: 'file-activity',
      model: 'grok-4.7',
      effort: 'high',
      send: [],
      canOpenTerminal: false,
    });
    expect(c1).toBeUndefined();

    // Transcripts: both plain JSONL, Cursor composerDiskKV, and index-only work honestly
    const trAg1 = wired.transcript('antigravity', agId(1), {});
    expect(trAg1.events.map((e) => e.text)).toEqual(['Check the worktree', 'Worktree verified']);
    expect(trAg1.meta.title).toBe('Desktop worktree thread');

    const trAg2 = wired.transcript('antigravity', agId(2), {});
    expect(trAg2.events).toEqual([]);
    expect(trAg2.meta.title).toBe('CLI thread without brain transcript');

    const trG1 = wired.transcript('grok', grokId(1), {});
    expect(trG1.events.map((e) => e.text)).toEqual(['Inspect native store', 'Store looks clean']);

    expect(() => wired.transcript('cursor', cursorId(1), {})).toThrow();

    // Read-only guarantee: sending and opening a terminal are refused for all three runtimes
    await expect(wired.send('antigravity', agId(1), { text: 'hello', mode: 'continue', permission: 'read-only' })).rejects.toThrow(/read-only/i);
    await expect(wired.send('cursor', cursorId(1), { text: 'hello', mode: 'continue', permission: 'read-only' })).rejects.toThrow();
    await expect(wired.openTerminal('grok', grokId(1))).rejects.toThrow(/can't open this conversation in a terminal/i);
    await expect(wired.openTerminal('cursor', cursorId(1))).rejects.toThrow();

    // HTTP routes expose antigravity, grok and cursor reads and refuse sends
    const saved = { ag: process.env.AGENTIC_OS_ANTIGRAVITY_DIRS, grok: process.env.AGENTIC_OS_GROK_SESSIONS, cursor: process.env.AGENTIC_OS_CURSOR_USER };
    process.env.AGENTIC_OS_ANTIGRAVITY_DIRS = agRoot;
    process.env.AGENTIC_OS_GROK_SESSIONS = grokRoot;
    process.env.AGENTIC_OS_CURSOR_USER = cursorUser;
    try {
      const httpApp = testApp();
      await call(httpApp.app, 'POST', '/api/projects', { name: 'Demo Repo', rootPath: projectRoot });
      const rAg = await call(httpApp.app, 'GET', `/api/agents/antigravity/${agId(1)}`);
      expect(rAg.status).toBe(200);
      expect(rAg.json.agent.title).toBe('Desktop worktree thread');

      const rAgTr = await call(httpApp.app, 'GET', `/api/agents/antigravity/${agId(1)}/transcript`);
      expect(rAgTr.status).toBe(200);
      expect(rAgTr.json.events).toHaveLength(2);

      const rGrok = await call(httpApp.app, 'GET', `/api/agents/grok/${grokId(1)}`);
      expect(rGrok.status).toBe(200);
      expect(rGrok.json.agent.title).toBe('Grok CLI native session');

      const rGrokTr = await call(httpApp.app, 'GET', `/api/agents/grok/${grokId(1)}/transcript`);
      expect(rGrokTr.status).toBe(200);
      expect(rGrokTr.json.events).toHaveLength(2);

      const rCursor = await call(httpApp.app, 'GET', `/api/agents/cursor/${cursorId(1)}`);
      expect(rCursor.status).toBe(404);

      const rCursorTr = await call(httpApp.app, 'GET', `/api/agents/cursor/${cursorId(1)}/transcript`);
      expect(rCursorTr.status).toBe(404);

      for (const [provider, id, reason] of [
        ['antigravity', agId(1), 'Importing it into the CLI copies its history.'],
        ['antigravity', agId(2), 'The original folder or conversation file isn\'t available.'],
        ['grok', grokId(1), 'Use an agent’s message review card'],
      ]) {
        const rSend = await call(httpApp.app, 'POST', `/api/agents/${provider}/${id}/messages`, { text: 'hi', mode: 'continue', permission: 'read-only', confirmed: true }, ownerAct(httpApp.ctx));
        expect(rSend).toMatchObject({ status: 400, json: { error: expect.stringContaining(reason) } });
      }

      const rCursorSend = await call(httpApp.app, 'POST', `/api/agents/cursor/${cursorId(1)}/messages`, { text: 'hi', mode: 'continue', permission: 'read-only' }, ownerAct(httpApp.ctx));
      expect(rCursorSend.status).toBe(404);
    } finally {
      if (saved.ag === undefined) delete process.env.AGENTIC_OS_ANTIGRAVITY_DIRS; else process.env.AGENTIC_OS_ANTIGRAVITY_DIRS = saved.ag;
      if (saved.grok === undefined) delete process.env.AGENTIC_OS_GROK_SESSIONS; else process.env.AGENTIC_OS_GROK_SESSIONS = saved.grok;
      if (saved.cursor === undefined) delete process.env.AGENTIC_OS_CURSOR_USER; else process.env.AGENTIC_OS_CURSOR_USER = saved.cursor;
    }
    void app;
  });
});
