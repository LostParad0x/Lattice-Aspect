import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { loadReadOnlySqlite } from '../agents/native-worktree.js';
import { antigravityState, clearAntigravityCache, findAntigravityTranscript, parseAntigravityRecord, readAntigravityThreads } from '../agents/antigravity-index.js';

const agId = (n: number) => `aaaaaaaa-1111-4111-8111-${String(n).padStart(12, '0')}`;

interface AgRow {
  conversation_id: string;
  title?: string;
  preview?: string;
  step_count?: number;
  last_modified_time: string;
  workspace_uris?: string;
  status?: string;
  source?: string;
  parent_conversation_id?: string;
  nesting_depth?: number;
  killed?: number;
  last_user_input_time?: string;
  app_data_dir?: string;
  raw_summary?: Buffer | null;
}

function writeAntigravityDb(root: string, rows: AgRow[]): string {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'conversation_summaries.db');
  const sqlite = loadReadOnlySqlite()!;
  const db = new sqlite.DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL DEFAULT "[]",
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        last_user_input_time datetime NOT NULL DEFAULT "0001-01-01 00:00:00+00:00",
        app_data_dir text NOT NULL DEFAULT "",
        raw_summary blob
      );
      DELETE FROM conversation_summaries;
    `);
    const ins = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, source, parent_conversation_id, nesting_depth, killed, last_user_input_time, app_data_dir, raw_summary
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      ins.run(
        r.conversation_id,
        r.title ?? '',
        r.preview ?? 'UNREAD_PREVIEW_SENTINEL',
        r.step_count ?? 4,
        r.last_modified_time,
        r.workspace_uris ?? '[]',
        r.status ?? 'CASCADE_RUN_STATUS_IDLE',
        r.source ?? '',
        r.parent_conversation_id ?? '',
        r.nesting_depth ?? 0,
        r.killed ?? 0,
        r.last_user_input_time ?? '0001-01-01 00:00:00+00:00',
        r.app_data_dir ?? '',
        r.raw_summary ?? Buffer.from('UNREAD_RAW_SUMMARY_SENTINEL'),
      );
    }
  } finally {
    db.close();
  }
  return file;
}

function writeBrainTranscript(root: string, id: string, records: unknown[]): string {
  const file = path.join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

afterEach(() => clearAntigravityCache());

describe('Antigravity native thread reader', () => {
  it('lists top-level desktop and CLI threads, skips subagents, redacts titles, and never reads preview or raw_summary', () => {
    const base = tmpDir('aos-agidx-');
    const desktop = path.join(base, 'antigravity');
    const cli = path.join(base, 'antigravity-cli');
    writeAntigravityDb(desktop, [
      {
        conversation_id: agId(1),
        title: 'Build feature with sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
        last_modified_time: '2026-11-23 17:55:45.4346318+00:00',
        last_user_input_time: '2026-11-23 17:43:59.435576+00:00',
        workspace_uris: JSON.stringify(['file:///c%3A/Users/you/projects/demo']),
        status: 'CASCADE_RUN_STATUS_RUNNING',
        app_data_dir: 'antigravity',
      },
      {
        conversation_id: agId(2),
        title: 'Subagent worker',
        last_modified_time: '2026-11-23 17:50:00+00:00',
        parent_conversation_id: agId(1),
        nesting_depth: 1,
      },
      {
        conversation_id: agId(3),
        title: '',
        last_modified_time: '2026-11-23 12:00:00+00:00',
        workspace_uris: JSON.stringify(['file:///C:/Users/you/projects/cli-repo']),
        source: 'CORTEX_TRAJECTORY_SOURCE_CLI',
        app_data_dir: 'antigravity',
      },
      {
        conversation_id: '../../escape',
        title: 'Invalid id',
        last_modified_time: '2026-11-23 17:59:00+00:00',
      },
    ]);
    writeAntigravityDb(cli, [
      {
        conversation_id: agId(3),
        title: 'CLI thread title',
        last_modified_time: '2026-11-23 12:00:00+00:00',
        workspace_uris: JSON.stringify(['file:///C:/Users/you/projects/cli-repo']),
        app_data_dir: 'antigravity-cli',
      },
    ]);
    const tr = writeBrainTranscript(desktop, agId(1), [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-23T17:43:59Z', content: 'Inspect the store' },
    ]);

    const threads = readAntigravityThreads([desktop, cli]);
    expect(threads.map((t) => t.id)).toEqual([agId(1), agId(3)]);
    expect(threads[0]).toMatchObject({
      id: agId(1),
      title: 'Build feature with [redacted api key]',
      origin: 'antigravity-desktop',
      cwd: 'c:\\Users\\you\\projects\\demo',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      killed: false,
      transcriptFile: fs.realpathSync.native(tr),
    });
    expect(threads[1]).toMatchObject({
      id: agId(3),
      title: 'CLI thread title',
      origin: 'antigravity-cli',
      cwd: 'C:\\Users\\you\\projects\\cli-repo',
    });
    const serialized = JSON.stringify(threads);
    expect(serialized).not.toContain('UNREAD_PREVIEW_SENTINEL');
    expect(serialized).not.toContain('UNREAD_RAW_SUMMARY_SENTINEL');
    expect(findAntigravityTranscript([desktop, cli], agId(1))).toBe(fs.realpathSync.native(tr));
    expect(findAntigravityTranscript([desktop, cli], '../../escape')).toBeUndefined();
  });

  it('resolves a linked git worktree back to its main repository root for project matching', () => {
    const base = tmpDir('aos-ag-wt-');
    const repo = path.join(base, 'repo');
    const wt = path.join(base, 'worktrees', 'repo', 'feature_branch');
    fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'feature_branch'), { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'feature_branch').replace(/\\/g, '/')}\n`, 'utf8');

    const root = path.join(base, 'antigravity');
    const uri = `file:///${wt.replace(/\\/g, '/')}`;
    writeAntigravityDb(root, [
      { conversation_id: agId(4), title: 'Worktree thread', last_modified_time: '2026-11-23 17:00:00+00:00', workspace_uris: JSON.stringify([uri]) },
    ]);
    const [thread] = readAntigravityThreads(root);
    expect(thread).toBeDefined();
    expect(thread!.cwd?.toLowerCase()).toBe(wt.toLowerCase());
    expect(thread!.repoRoot?.toLowerCase()).toBe(repo.toLowerCase());
  });

  it('returns empty for a missing store and keeps the last good reading when locked or corrupted', () => {
    const base = tmpDir('aos-ag-lock-');
    expect(readAntigravityThreads(undefined)).toEqual([]);
    expect(readAntigravityThreads(path.join(base, 'missing'))).toEqual([]);

    const root = path.join(base, 'antigravity');
    const dbFile = writeAntigravityDb(root, [{ conversation_id: agId(5), title: 'Good reading', last_modified_time: '2026-11-23 16:00:00+00:00' }]);
    fs.utimesSync(dbFile, 1_790_000_000, 1_790_000_000);
    expect(readAntigravityThreads(root).map((t) => t.title)).toEqual(['Good reading']);

    // Simulate a database overwritten/corrupted or locked mid-write
    fs.writeFileSync(dbFile, 'not-a-sqlite-file');
    expect(readAntigravityThreads(root).map((t) => t.title)).toEqual(['Good reading']);

    // Fresh unreadable store degrades cleanly to empty
    const corrupt = path.join(base, 'corrupt');
    fs.mkdirSync(corrupt, { recursive: true });
    fs.writeFileSync(path.join(corrupt, 'conversation_summaries.db'), 'not-a-sqlite-file');
    expect(readAntigravityThreads(corrupt)).toEqual([]);
  });

  it('degrades plainly on newer schemas: reads when optional columns change, returns empty when required columns disappear', () => {
    const base = tmpDir('aos-ag-schema-');
    const sqlite = loadReadOnlySqlite()!;

    // Newer shape with extra unknown columns and fewer optional columns
    const evolved = path.join(base, 'evolved');
    fs.mkdirSync(evolved, { recursive: true });
    const db1 = new sqlite.DatabaseSync(path.join(evolved, 'conversation_summaries.db'));
    try {
      db1.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id text PRIMARY KEY,
          title text NOT NULL,
          last_modified_time datetime NOT NULL,
          workspace_uris text NOT NULL,
          future_flag integer NOT NULL DEFAULT 1
        );
        INSERT INTO conversation_summaries VALUES ('${agId(6)}', 'Evolved schema', '2026-11-23 15:00:00+00:00', '["file:///C:/Users/you/proj"]', 9);
      `);
    } finally {
      db1.close();
    }
    const threads = readAntigravityThreads(evolved);
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ id: agId(6), title: 'Evolved schema', cwd: 'C:\\Users\\you\\proj', origin: 'unknown' });

    // Breaking newer shape: renamed table / missing required columns -> degrades plainly to []
    const breaking = path.join(base, 'breaking');
    fs.mkdirSync(breaking, { recursive: true });
    const db2 = new sqlite.DatabaseSync(path.join(breaking, 'conversation_summaries.db'));
    try {
      db2.exec(`CREATE TABLE conversations_v2 (id text PRIMARY KEY, label text); INSERT INTO conversations_v2 VALUES ('${agId(7)}', 'New table');`);
    } finally {
      db2.close();
    }
    expect(readAntigravityThreads(breaking)).toEqual([]);
  });

  it('derives honest state without inventing idle and parses plain transcript JSONL with redaction', () => {
    const now = Date.parse('2026-11-23T18:00:00.000Z');
    expect(antigravityState({ id: agId(1), origin: 'antigravity-desktop', workspacePaths: [], status: 'CASCADE_RUN_STATUS_RUNNING', killed: false, stepCount: 5, lastModifiedAt: '2026-11-23T17:58:00.000Z' }, now)).toEqual({ state: 'working', stateSource: 'transcript' });
    expect(antigravityState({ id: agId(1), origin: 'antigravity-desktop', workspacePaths: [], status: 'CASCADE_RUN_STATUS_RUNNING', killed: true, stepCount: 5, lastModifiedAt: '2026-11-23T17:58:00.000Z' }, now)).toEqual({ state: 'active', stateSource: 'file-activity' });
    expect(antigravityState({ id: agId(1), origin: 'antigravity-desktop', workspacePaths: [], status: 'CASCADE_RUN_STATUS_IDLE', killed: false, stepCount: 5, lastModifiedAt: '2026-11-23T17:55:00.000Z' }, now)).toEqual({ state: 'active', stateSource: 'file-activity' });
    expect(antigravityState({ id: agId(1), origin: 'antigravity-desktop', workspacePaths: [], status: 'CASCADE_RUN_STATUS_IDLE', killed: false, stepCount: 5, lastModifiedAt: '2026-11-23T16:00:00.000Z' }, now)).toEqual({ state: 'ended', stateSource: 'file-activity' });

    const meta: { model?: string; startedAt?: string; firstUserText?: string } = {};
    const u = parseAntigravityRecord({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-23T17:00:00Z', content: 'Check key sk-ant-api03-abcdefghijklmnopqrstuvwxyz' }, 0, meta);
    const p = parseAntigravityRecord({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-23T17:00:05Z', model: 'gemini-4-neon-high', thinking: 'Checking store', content: 'All clear', tool_calls: [{ name: 'read_file', args: { Path: 'C:\\Users\\you\\repo\\README.md' } }] }, 100, meta);
    const g = parseAntigravityRecord({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-23T17:00:06Z', content: 'File read ok' }, 200, meta);

    expect(meta).toMatchObject({ model: 'gemini-4-neon-high', startedAt: '2026-11-23T17:00:00.000Z' });
    expect(u).toEqual([{ id: '0:0', at: '2026-11-23T17:00:00.000Z', role: 'user', kind: 'text', text: 'Check key [redacted api key]' }]);
    expect(p.map((e) => e.kind)).toEqual(['thinking', 'text', 'tool_call']);
    expect(p[2]!.tool).toEqual({ name: 'read_file', summary: 'C:\\Users\\you\\repo\\README.md' });
    expect(g).toEqual([{ id: '200:0', at: '2026-11-23T17:00:06.000Z', role: 'tool', kind: 'tool_result', text: 'File read ok' }]);
  });
});
