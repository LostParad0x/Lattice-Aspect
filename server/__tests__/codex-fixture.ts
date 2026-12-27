import fs from 'node:fs';
import path from 'node:path';
import { loadSqlite } from '../agents/codex-index.js';

/**
 * A stand-in for Codex's thread index (<CODEX_HOME>/state_<n>.sqlite). Its threads table carries the kinds of columns
 * the real one holds beside the five Agentic OS may read: first messages, previews, folders, account ids, sandbox
 * settings and git remotes, with credential-looking values. None of the markers below may ever come out.
 */
export const CODEX_SENSITIVE = {
  first_user_message: 'Use sk-ant-api03-CODEXFIXTURESECRET00000001 to deploy',
  preview: 'CODEX-PREVIEW-0002',
  cwd: 'C:\\Fixture\\Codex-Private-0003',
  creator_account_id: 'CODEX-ACCOUNT-0004',
  sandbox_policy: '{"mode":"CODEX-SANDBOX-0005"}',
  git_origin_url: 'https://codex-fixture.example/repo.git',
};

export const CODEX_MARKERS = ['CODEXFIXTURESECRET', 'CODEX-PREVIEW', 'Codex-Private', 'CODEX-ACCOUNT', 'CODEX-SANDBOX', 'codex-fixture.example'];

export const threadId = (n: number) => `01a0${String(n).padStart(4, '0')}-1111-7222-8333-${String(n).padStart(12, '0')}`;

export interface CodexRow {
  id: string;
  source: string;
  name?: string | null;
  title?: string | null;
  archived?: number;
  thread_source?: string | null;
  originator?: string | null;
}

/** Writes <codexHome>/<file> with a threads table shaped like Codex's, sensitive columns included. */
export function writeCodexIndex(codexHome: string, rows: CodexRow[], file = 'state_5.sqlite'): string {
  fs.mkdirSync(codexHome, { recursive: true });
  const dbFile = path.join(codexHome, file);
  fs.rmSync(dbFile, { force: true });
  const db = new (loadSqlite()!.DatabaseSync)(dbFile);
  db.exec(`create table threads (id text primary key, rollout_path text, created_at integer, updated_at integer, source text, model_provider text, cwd text, title text,
    sandbox_policy text, approval_mode text, archived integer, first_user_message text, thread_source text, preview text, name text, originator text,
    creator_account_id text, git_origin_url text, updated_at_ms integer)`);
  const insert = db.prepare(`insert into threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, archived,
    first_user_message, thread_source, preview, name, originator, creator_account_id, git_origin_url, updated_at_ms) values (?, ?, 0, 0, ?, 'openai', ?, ?, ?, 'never', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const r of rows) {
    const s = CODEX_SENSITIVE;
    insert.run(r.id, `C:\\rollouts\\${r.id}.jsonl`, r.source, s.cwd, r.title ?? null, s.sandbox_policy, r.archived ?? 0, s.first_user_message, r.thread_source ?? 'user', s.preview, r.name ?? null, r.originator ?? null, s.creator_account_id, s.git_origin_url, Date.now());
  }
  db.close();
  return dbFile;
}
