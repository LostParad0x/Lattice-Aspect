import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.js';
import { loadReadOnlySqlite } from '../agents/native-worktree.js';
import { clearGrokCache, findGrokTranscript, grokState, parseGrokRecord, readGrokThreads } from '../agents/grok-index.js';

const grokId = (n: number) => `01a20388-a4b0-7fc0-be5c-${String(n).padStart(12, '0')}`;

function writeGrokSearchDb(root: string, rows: Array<{ session_id: string; cwd: string; updated_at: number; title: string; content?: string }>): string {
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'session_search.sqlite');
  const sqlite = loadReadOnlySqlite()!;
  const db = new sqlite.DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_docs (
        session_id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL
      );
      DELETE FROM session_docs;
    `);
    const ins = db.prepare('INSERT INTO session_docs VALUES (?, ?, ?, ?, ?, ?)');
    for (const r of rows) {
      ins.run(r.session_id, r.cwd, r.updated_at, r.title, r.content ?? 'UNREAD_GROK_CONTENT_SENTINEL', 'hash');
    }
  } finally {
    db.close();
  }
  return file;
}

function writeGrokSession(root: string, cwd: string, id: string, opts: { summary?: Record<string, unknown>; history?: unknown[] }): { dir: string; chatFile?: string } {
  const dir = path.join(root, encodeURIComponent(cwd), id);
  fs.mkdirSync(dir, { recursive: true });
  if (opts.summary) fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(opts.summary), 'utf8');
  let chatFile: string | undefined;
  if (opts.history) {
    chatFile = path.join(dir, 'chat_history.jsonl');
    fs.writeFileSync(chatFile, opts.history.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  }
  return { dir, chatFile };
}

afterEach(() => clearGrokCache());

describe('Grok CLI native thread reader', () => {
  it('lists sessions from summary.json and session_search.sqlite, redacts titles, and never exposes content or encrypted reasoning', () => {
    const root = path.join(tmpDir('aos-grokidx-'), 'sessions');
    const cwd = 'C:\\Users\\you\\projects\\alpha';
    writeGrokSearchDb(root, [
      { session_id: grokId(1), cwd, updated_at: 1795355647, title: 'Fallback search title' },
      { session_id: grokId(2), cwd: 'C:\\Users\\you\\projects\\beta', updated_at: 1795350000, title: 'Index only sk-ant-api03-abcdefghijklmnopqrstuvwxyz' },
    ]);
    const { chatFile } = writeGrokSession(root, cwd, grokId(1), {
      summary: {
        info: { id: grokId(1), cwd },
        generated_title: 'Investigate build with sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
        created_at: '2026-11-22T13:50:00.000Z',
        updated_at: '2026-11-22T13:54:47.000Z',
        last_active_at: '2026-11-22T13:54:47.000Z',
        current_model_id: 'grok-4.7',
        reasoning_effort: 'high',
        git_root_dir: 'C:/Users/you/projects/alpha/',
        sandbox_profile: 'workspace',
        session_summary: 'UNREAD_SUMMARY_BODY_SENTINEL',
      },
      history: [
        { type: 'system', content: 'System prompt' },
        { type: 'user', content: [{ type: 'text', text: 'Run checks' }] },
      ],
    });

    const threads = readGrokThreads(root);
    expect(threads.map((t) => t.id)).toEqual([grokId(1), grokId(2)]);
    expect(threads[0]).toMatchObject({
      id: grokId(1),
      title: 'Investigate build with [redacted api key]',
      cwd: 'C:\\Users\\you\\projects\\alpha',
      model: 'grok-4.7',
      effort: 'high',
      sandbox: 'workspace',
      startedAt: '2026-11-22T13:50:00.000Z',
      transcriptFile: fs.realpathSync.native(chatFile!),
    });
    expect(threads[1]).toMatchObject({
      id: grokId(2),
      title: 'Index only [redacted api key]',
      cwd: 'C:\\Users\\you\\projects\\beta',
    });
    const serialized = JSON.stringify(threads);
    expect(serialized).not.toContain('UNREAD_GROK_CONTENT_SENTINEL');
    expect(serialized).not.toContain('UNREAD_SUMMARY_BODY_SENTINEL');
    expect(findGrokTranscript(root, grokId(1))).toBe(fs.realpathSync.native(chatFile!));
    expect(findGrokTranscript(root, '../../bad')).toBeUndefined();
  });

  it('resolves git worktrees when git_root_dir is absent in summary.json', () => {
    const base = tmpDir('aos-grok-wt-');
    const repo = path.join(base, 'repo');
    const wt = path.join(base, 'wt', 'branch');
    fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'branch'), { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'branch')}\n`, 'utf8');

    const root = path.join(base, 'sessions');
    writeGrokSession(root, wt, grokId(3), {
      summary: { info: { id: grokId(3), cwd: wt }, generated_title: 'Worktree session', updated_at: '2026-11-23T12:00:00Z' },
    });
    const [thread] = readGrokThreads(root);
    expect(thread!.cwd?.toLowerCase()).toBe(wt.toLowerCase());
    expect(thread!.repoRoot?.toLowerCase()).toBe(repo.toLowerCase());
  });

  it('handles missing, locked, or corrupted stores and degrades plainly on newer schemas', () => {
    const base = tmpDir('aos-grok-err-');
    expect(readGrokThreads(undefined)).toEqual([]);
    expect(readGrokThreads(path.join(base, 'missing'))).toEqual([]);

    const root = path.join(base, 'sessions');
    const dbFile = writeGrokSearchDb(root, [{ session_id: grokId(4), cwd: 'C:\\Users\\you\\proj', updated_at: 1795355647, title: 'Cached index row' }]);
    fs.utimesSync(dbFile, 1_790_000_000, 1_790_000_000);
    expect(readGrokThreads(root).map((t) => t.title)).toEqual(['Cached index row']);

    // Corrupted/locked DB keeps last good cache
    fs.writeFileSync(dbFile, 'corrupted');
    expect(readGrokThreads(root).map((t) => t.title)).toEqual(['Cached index row']);

    // Newer incompatible DB schema degrades plainly while folder summaries still read
    const evolved = path.join(base, 'evolved');
    fs.mkdirSync(evolved, { recursive: true });
    const sqlite = loadReadOnlySqlite()!;
    const db = new sqlite.DatabaseSync(path.join(evolved, 'session_search.sqlite'));
    try {
      db.exec("CREATE TABLE sessions_v9 (uuid TEXT PRIMARY KEY, label TEXT); INSERT INTO sessions_v9 VALUES ('x', 'y');");
    } finally {
      db.close();
    }
    writeGrokSession(evolved, 'C:\\Users\\you\\proj', grokId(5), {
      summary: { info: { id: grokId(5), cwd: 'C:\\Users\\you\\proj' }, generated_title: 'Still readable from folder', chat_format_version: 99, future_nested: { a: 1 } },
    });
    const threads = readGrokThreads(evolved);
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ id: grokId(5), title: 'Still readable from folder' });
  });

  it('derives honest file-activity state and parses chat_history.jsonl while skipping synthetic user prompts and encrypted_content', () => {
    const now = Date.parse('2026-11-23T18:00:00.000Z');
    expect(grokState({ id: grokId(1), lastActivityAt: '2026-11-23T17:55:00.000Z' }, now)).toEqual({ state: 'active', stateSource: 'file-activity' });
    expect(grokState({ id: grokId(1), lastActivityAt: '2026-11-23T17:00:00.000Z' }, now)).toEqual({ state: 'ended', stateSource: 'file-activity' });

    const meta: { model?: string; effort?: string; firstUserText?: string } = {};
    expect(parseGrokRecord({ type: 'system', content: 'hidden system prompt' }, 0, meta)).toEqual([]);
    expect(parseGrokRecord({ type: 'user', synthetic_reason: 'bootstrap', content: [{ type: 'text', text: 'internal' }] }, 10, meta)).toEqual([]);
    const u = parseGrokRecord({ type: 'user', content: [{ type: 'text', text: 'Inspect key sk-ant-api03-abcdefghijklmnopqrstuvwxyz' }] }, 20, meta);
    const r = parseGrokRecord({ type: 'reasoning', id: 'r1', status: 'completed', summary: [{ type: 'text', text: 'Thinking step' }], encrypted_content: 'SECRET_CIPHERTEXT_BLOB' }, 30, meta);
    const a = parseGrokRecord({ type: 'assistant', model_id: 'grok-4.7', reasoning_effort: 'medium', content: 'Running tool', tool_calls: [{ id: 'c1', name: 'read_file', arguments: '{"file_path":"C:\\\\Users\\\\you\\\\a.ts"}' }] }, 40, meta);
    const tr = parseGrokRecord({ type: 'tool_result', tool_call_id: 'c1', content: 'file contents' }, 50, meta);

    expect(meta).toEqual({ firstUserText: 'Inspect key sk-ant-api03-abcdefghijklmnopqrstuvwxyz', model: 'grok-4.7', effort: 'medium' });
    expect(u).toEqual([{ id: '20:0', role: 'user', kind: 'text', text: 'Inspect key [redacted api key]' }]);
    expect(r).toEqual([{ id: '30:0', role: 'assistant', kind: 'thinking', text: 'Thinking step' }]);
    expect(JSON.stringify(r)).not.toContain('SECRET_CIPHERTEXT_BLOB');
    expect(a.map((e) => e.kind)).toEqual(['text', 'tool_call']);
    expect(a[1]!.tool).toEqual({ name: 'read_file', callId: 'c1', summary: 'C:\\Users\\you\\a.ts' });
    expect(tr).toEqual([{ id: '50:0', role: 'tool', kind: 'tool_result', tool: { name: 'tool', callId: 'c1' }, text: 'file contents' }]);
  });
});
