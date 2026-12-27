import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isInside } from '../lib/paths.js';
import { cleanTitle } from './app-index.js';
import { SESSION_ID_RE } from './transcripts.js';

/**
 * Codex's own thread index, read strictly read-only. Codex keeps it in <CODEX_HOME>/state_<n>.sqlite (state_5 on this
 * machine on 2026-10-02), and its desktop app, CLI and app-server daemon all share it. The desktop app lists a thread
 * when its source is interactive: "vscode" for the app and IDE clients, "cli" for the terminal. Headless "exec"
 * threads, which include the ones Agentic OS starts, and sub-agent threads are not listed there.
 *  - Only five columns are selected: id, name, title, archived and source. Nothing else in the database (first
 *    messages, previews, folders, git details, account ids, sandbox settings) is read at all.
 *  - The database is opened read-only, queried once and closed, and only when it or its write-ahead log has changed.
 *  - The newest state_<n>.sqlite that is a plain file inside CODEX_HOME is used. Links, and paths that resolve
 *    elsewhere, are refused.
 *  - A database that cannot be read (locked, or a different schema) keeps the last good reading, or is an empty index.
 *    Errors are not logged.
 */

export interface CodexAppThread {
  id: string;
  title?: string;
  archived: boolean;
  /** The interactive source the thread came from: the desktop app (or an IDE), or the terminal. */
  source: 'vscode' | 'cli';
}

const DB_RE = /^state_(\d{1,4})\.sqlite$/;
const cache = new Map<string, { key: string; threads: Map<string, CodexAppThread> }>();

/** Thread id → the thread as the Codex app lists it. A missing or unreadable index is an empty map. */
export function readCodexIndex(codexHome: string | undefined): Map<string, CodexAppThread> {
  const db = codexHome ? stateDb(codexHome) : undefined;
  if (!db) return new Map();
  const wal = safeStat(`${db.file}-wal`);
  const key = `${db.st.mtimeMs}|${db.st.size}|${wal?.mtimeMs ?? 0}|${wal?.size ?? 0}`;
  const hit = cache.get(db.file);
  if (hit?.key === key) return hit.threads;
  const sqlite = loadSqlite();
  if (!sqlite) return new Map();
  let conn: DatabaseSync | undefined;
  try {
    conn = new sqlite.DatabaseSync(db.file, { readOnly: true });
    const threads = new Map<string, CodexAppThread>();
    for (const row of conn.prepare(`select id, name, title, archived, source from threads where source in ('vscode', 'cli')`).all()) {
      const id = typeof row.id === 'string' && SESSION_ID_RE.test(row.id) ? row.id.toLowerCase() : undefined;
      if (!id || (row.source !== 'vscode' && row.source !== 'cli')) continue;
      const title = cleanTitle(typeof row.name === 'string' && row.name.trim() ? row.name : typeof row.title === 'string' ? row.title : '');
      threads.set(id, { id, ...(title ? { title } : {}), archived: Number(row.archived) === 1, source: row.source });
    }
    cache.set(db.file, { key, threads });
    return threads;
  } catch {
    // locked, mid-migration or a different schema: keep the last good reading until it reads cleanly again
    return hit?.threads ?? new Map();
  } finally {
    try {
      conn?.close();
    } catch {
      // already closed
    }
  }
}

/** The newest state_<n>.sqlite that is a plain file whose real path stays inside CODEX_HOME. */
function stateDb(codexHome: string): { file: string; st: fs.Stats } | undefined {
  let base: string;
  let names: fs.Dirent[];
  try {
    base = fs.realpathSync.native(codexHome);
    names = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const best = names
    .filter((e) => e.isFile() && DB_RE.test(e.name))
    .sort((a, b) => Number(DB_RE.exec(b.name)![1]) - Number(DB_RE.exec(a.name)![1]))[0];
  if (!best) return undefined;
  const file = path.join(base, best.name);
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && isInside(base, fs.realpathSync.native(file)) ? { file, st } : undefined;
  } catch {
    return undefined;
  }
}

let sqliteModule: { DatabaseSync: typeof DatabaseSync } | null | undefined;

/** node:sqlite is still flagged experimental in Node 22. Its one-time warning is dropped so the service log stays clean. */
export function loadSqlite(): { DatabaseSync: typeof DatabaseSync } | null {
  if (sqliteModule !== undefined) return sqliteModule;
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (/sqlite/i.test(typeof warning === 'string' ? warning : warning.message)) return;
    (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqliteModule = (process.getBuiltinModule('node:sqlite') as { DatabaseSync: typeof DatabaseSync } | undefined) ?? null;
  } catch {
    sqliteModule = null;
  } finally {
    process.emitWarning = emit;
  }
  return sqliteModule;
}

function safeStat(p: string): fs.Stats | undefined {
  try {
    return fs.statSync(p);
  } catch {
    return undefined;
  }
}
