import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentEvent, AgentState } from '../../shared/types.js';
import { isInside } from '../lib/paths.js';
import { capNativeText, cleanNativeTitle, fileUriToPath, loadReadOnlySqlite, NATIVE_ID_RE, parseNativeTimestamp, resolveWorktreeRepo, safeLstat, safeStat, summarizeNativeToolInput } from './native-worktree.js';

/**
 * Antigravity desktop app and CLI (`agy`) thread stores, read strictly read-only.
 * Layout inspected on this PC on 2026-11-23 (`agy` 1.5.14, Antigravity desktop app):
 *   - Desktop/IDE store: `~/.gemini/antigravity/conversation_summaries.db` (SQLite WAL, no sign-in tables)
 *   - CLI store: `~/.gemini/antigravity-cli/conversation_summaries.db` (identical schema, no sign-in tables)
 *   - Plain JSONL transcript (when written): `<root>/brain/<uuid>/.system_generated/logs/transcript.jsonl`
 *   - Per-conversation primary DB (`conversations/<uuid>.db`) stores protobuf blobs and is NOT opened here.
 *
 * Safety and honesty rules:
 *  - Only allow-listed metadata columns of `conversation_summaries` are selected (`preview`, `raw_summary` and
 *    `conversations_fts` are never queried). Schema columns are inspected via `PRAGMA table_info` so a newer build
 *    that adds or drops optional columns degrades cleanly instead of failing.
 *  - Every SQLite handle is opened `{ readOnly: true }`, queried once and closed, and only re-opened when the DB or
 *    its `-wal` file changes. Locked or unreadable databases keep the last good reading (or empty); errors are not logged.
 *  - Only plain files whose real path stays inside the configured root are read; symlinks and junctions are skipped.
 *  - Subagent rows (`nesting_depth > 0` or non-empty `parent_conversation_id`) are omitted, matching Claude and Codex.
 *  - Workspace URIs are decoded and git worktree `.git` pointers are resolved read-only so worktree threads match their
 *    repository's project without spawning git.
 */

export interface AntigravityThread {
  id: string;
  title?: string;
  origin: 'antigravity-desktop' | 'antigravity-cli' | 'unknown';
  cwd?: string;
  /** Main repository root resolved from a linked git worktree `.git` file, when different from `cwd`. */
  repoRoot?: string;
  /** Every local folder listed in `workspace_uris`. */
  workspacePaths: string[];
  status?: string;
  killed: boolean;
  stepCount: number;
  lastModifiedAt?: string;
  lastUserInputAt?: string;
  /** Plain JSONL transcript file under `<root>/brain/<id>/.system_generated/logs/transcript.jsonl`, when present. */
  transcriptFile?: string;
  transcriptMtimeMs?: number;
  transcriptSize?: number;
}

export interface AntigravityParseMeta {
  title?: string;
  model?: string;
  startedAt?: string;
  firstUserText?: string;
}

const DB_NAME = 'conversation_summaries.db';
const ALLOWED_COLS = [
  'conversation_id',
  'title',
  'step_count',
  'last_modified_time',
  'workspace_uris',
  'status',
  'source',
  'parent_conversation_id',
  'nesting_depth',
  'killed',
  'last_user_input_time',
  'app_data_dir',
] as const;
const REQUIRED_COLS = ['conversation_id', 'last_modified_time'] as const;
const MAX_ROWS = 500;
const RUNNING_STALE_MS = 20 * 60 * 1000;
const ACTIVE_WINDOW_MS = 10 * 60 * 1000;

const dbCache = new Map<string, { key: string; rows: AntigravityThread[] }>();

/** Default Antigravity roots on disk: desktop app first, then CLI. */
export function defaultAntigravityDirs(home: string): string[] {
  return [path.join(home, '.gemini', 'antigravity'), path.join(home, '.gemini', 'antigravity-cli')];
}

/** Read and merge top-level Antigravity threads across one or more roots. Missing or unreadable roots are skipped. */
export function readAntigravityThreads(roots: string | string[] | undefined): AntigravityThread[] {
  if (!roots) return [];
  const list = Array.isArray(roots) ? roots : [roots];
  const merged = new Map<string, AntigravityThread>();
  for (const root of list) {
    for (const thread of readOneRoot(root)) {
      const prev = merged.get(thread.id);
      if (!prev) {
        merged.set(thread.id, thread);
        continue;
      }
      // Prefer the newer record; on ties or when one copy lacks a transcript/title, preserve what the other knows.
      const prevAt = prev.lastModifiedAt ?? '';
      const nextAt = thread.lastModifiedAt ?? '';
      const newer = nextAt > prevAt ? thread : prev;
      const older = newer === thread ? prev : thread;
      merged.set(thread.id, {
        ...older,
        ...newer,
        title: newer.title ?? older.title,
        cwd: newer.cwd ?? older.cwd,
        repoRoot: newer.repoRoot ?? older.repoRoot,
        workspacePaths: newer.workspacePaths.length ? newer.workspacePaths : older.workspacePaths,
        transcriptFile: newer.transcriptFile ?? older.transcriptFile,
        transcriptMtimeMs: newer.transcriptFile ? newer.transcriptMtimeMs : older.transcriptMtimeMs,
        transcriptSize: newer.transcriptFile ? newer.transcriptSize : older.transcriptSize,
        origin: newer.origin === older.origin ? newer.origin : 'unknown',
      });
    }
  }
  return [...merged.values()].sort((a, b) => (b.lastModifiedAt ?? '').localeCompare(a.lastModifiedAt ?? ''));
}

/** Locate the plain JSONL transcript for an Antigravity conversation, scoped strictly inside `<root>/brain/`. */
export function findAntigravityTranscript(roots: string | string[] | undefined, sessionId: string): string | undefined {
  if (!roots || !NATIVE_ID_RE.test(sessionId)) return undefined;
  const id = sessionId.toLowerCase();
  const list = Array.isArray(roots) ? roots : [roots];
  for (const root of list) {
    const file = scopedBrainTranscript(root, id);
    if (file) return file.file;
  }
  return undefined;
}

/**
 * Honest state derivation from `conversation_summaries.status` and modification time:
 *  - `CASCADE_RUN_STATUS_RUNNING` (not killed, updated within 20 min) -> `working` (`transcript`)
 *  - Otherwise recent writes (< 10 min) -> `active` (`file-activity`)
 *  - Otherwise -> `ended` (`file-activity`)
 * Never reports `idle` because Lattice Aspect does not probe Antigravity's live process.
 */
export function antigravityState(thread: AntigravityThread, nowMs = Date.now()): { state: AgentState; stateSource: 'transcript' | 'file-activity' } {
  const modifiedMs = Math.max(thread.lastModifiedAt ? Date.parse(thread.lastModifiedAt) : 0, thread.transcriptMtimeMs ?? 0);
  const age = modifiedMs > 0 ? Math.max(0, nowMs - modifiedMs) : Number.POSITIVE_INFINITY;
  if (thread.status === 'CASCADE_RUN_STATUS_RUNNING' && !thread.killed && age < RUNNING_STALE_MS) {
    return { state: 'working', stateSource: 'transcript' };
  }
  return { state: age < ACTIVE_WINDOW_MS ? 'active' : 'ended', stateSource: 'file-activity' };
}

/** Parse one JSON record from Antigravity's `brain/<id>/.system_generated/logs/transcript.jsonl` into AgentEvents. */
export function parseAntigravityRecord(rec: any, offset: number, meta: AntigravityParseMeta): AgentEvent[] {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return [];
  const at = parseNativeTimestamp(rec.created_at);
  if (at && (!meta.startedAt || at < meta.startedAt)) meta.startedAt = at;
  if (typeof rec.model === 'string' && rec.model.trim()) meta.model = rec.model.trim();
  const ev = (i: number, e: Omit<AgentEvent, 'id' | 'at'>): AgentEvent => ({ id: `${offset}:${i}`, ...(at ? { at } : {}), ...e });
  const type = typeof rec.type === 'string' ? rec.type : '';
  const source = typeof rec.source === 'string' ? rec.source : '';
  if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
    const text = typeof rec.content === 'string' ? rec.content.trim() : '';
    if (!text) return [];
    if (meta.firstUserText === undefined) meta.firstUserText = text;
    return [ev(0, { role: 'user', kind: 'text', ...capNativeText(text) })];
  }
  if (type === 'PLANNER_RESPONSE') {
    const out: AgentEvent[] = [];
    let i = 0;
    if (typeof rec.thinking === 'string' && rec.thinking.trim()) {
      out.push(ev(i++, { role: 'assistant', kind: 'thinking', ...capNativeText(rec.thinking.trim(), 4000) }));
    }
    if (typeof rec.content === 'string' && rec.content.trim()) {
      out.push(ev(i++, { role: 'assistant', kind: 'text', ...capNativeText(rec.content.trim()) }));
    }
    if (Array.isArray(rec.tool_calls)) {
      for (const tc of rec.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const name = typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : 'tool';
        const summary = summarizeNativeToolInput(tc.args);
        out.push(ev(i++, { role: 'assistant', kind: 'tool_call', tool: { name, ...(summary ? { summary: capNativeText(summary, 500).text } : {}) } }));
      }
    }
    return out;
  }
  if (type === 'GENERIC' && typeof rec.content === 'string' && rec.content.trim()) {
    const isError = rec.status === 'ERROR';
    return [ev(0, { role: 'tool', kind: isError ? 'error' : 'tool_result', ...(isError ? { isError: true } : {}), ...capNativeText(rec.content.trim(), 4000) })];
  }
  if (rec.status === 'ERROR' && typeof rec.content === 'string' && rec.content.trim()) {
    return [ev(0, { role: 'system', kind: 'error', isError: true, ...capNativeText(rec.content.trim(), 2000) })];
  }
  return [];
}

/** Clear the in-memory SQLite cache (for tests). */
export function clearAntigravityCache(): void {
  dbCache.clear();
}

// ------------------------------------------------------------------ internals

function readOneRoot(root: string): AntigravityThread[] {
  let base: string;
  try {
    base = fs.realpathSync.native(root);
    if (!fs.statSync(base).isDirectory()) return [];
  } catch {
    return [];
  }
  const dbFile = path.join(base, DB_NAME);
  const st = safeLstat(dbFile);
  if (!st || !st.isFile()) return [];
  try {
    if (!isInside(base, fs.realpathSync.native(dbFile))) return [];
  } catch {
    return [];
  }
  const wal = safeStat(`${dbFile}-wal`);
  const key = `${st.mtimeMs}|${st.size}|${wal?.mtimeMs ?? 0}|${wal?.size ?? 0}`;
  const hit = dbCache.get(dbFile);
  if (hit?.key === key) return attachTranscripts(base, hit.rows);

  const sqlite = loadReadOnlySqlite();
  if (!sqlite) return [];
  let conn: DatabaseSync | undefined;
  try {
    conn = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    const cols = tableColumns(conn, 'conversation_summaries');
    if (!cols || !REQUIRED_COLS.every((c) => cols.has(c))) {
      // Missing table or incompatible newer schema: degrade plainly to empty.
      dbCache.set(dbFile, { key, rows: [] });
      return [];
    }
    const selectCols = ALLOWED_COLS.filter((c) => cols.has(c));
    const sql = `SELECT ${selectCols.join(', ')} FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ${MAX_ROWS}`;
    const rawRows = conn.prepare(sql).all() as Array<Record<string, unknown>>;
    const out: AntigravityThread[] = [];
    for (const row of rawRows) {
      const id = typeof row.conversation_id === 'string' && NATIVE_ID_RE.test(row.conversation_id) ? row.conversation_id.toLowerCase() : undefined;
      if (!id) continue;
      // Skip subagent conversations (nested beneath a parent thread).
      const depth = typeof row.nesting_depth === 'number' ? row.nesting_depth : Number(row.nesting_depth ?? 0);
      const parent = typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '';
      if ((Number.isFinite(depth) && depth > 0) || parent.length > 0) continue;

      const workspacePaths = parseWorkspaceUris(row.workspace_uris);
      const cwd = pickPrimaryWorkspace(workspacePaths);
      const repoRoot = cwd ? resolveWorktreeRepo(cwd) : undefined;
      const title = typeof row.title === 'string' && row.title.trim() ? cleanNativeTitle(row.title) : undefined;
      const source = typeof row.source === 'string' ? row.source.trim() : '';
      const appDataDir = typeof row.app_data_dir === 'string' ? row.app_data_dir.trim().toLowerCase() : '';
      const origin = source === 'CORTEX_TRAJECTORY_SOURCE_CLI' || (!source && appDataDir === 'antigravity-cli') ? 'antigravity-cli'
        : appDataDir === 'antigravity' ? 'antigravity-desktop' : 'unknown';
      const status = typeof row.status === 'string' && row.status.trim() ? row.status.trim() : undefined;
      const killed = Number(row.killed ?? 0) === 1;
      const stepCount = typeof row.step_count === 'number' && Number.isFinite(row.step_count) ? Math.max(0, Math.trunc(row.step_count)) : 0;
      const lastModifiedAt = parseNativeTimestamp(row.last_modified_time);
      const lastUserInputAt = parseNativeTimestamp(row.last_user_input_time);

      out.push({
        id,
        ...(title ? { title } : {}),
        origin,
        ...(cwd ? { cwd } : {}),
        ...(repoRoot ? { repoRoot } : {}),
        workspacePaths,
        ...(status ? { status } : {}),
        killed,
        stepCount,
        ...(lastModifiedAt ? { lastModifiedAt } : {}),
        ...(lastUserInputAt ? { lastUserInputAt } : {}),
      });
    }
    dbCache.set(dbFile, { key, rows: out });
    return attachTranscripts(base, out);
  } catch {
    // Locked, mid-write, or unreadable: keep the last good reading until it reads cleanly again.
    return hit ? attachTranscripts(base, hit.rows) : [];
  } finally {
    try {
      conn?.close();
    } catch {
      // already closed
    }
  }
}

function attachTranscripts(base: string, rows: AntigravityThread[]): AntigravityThread[] {
  return rows.map((row) => {
    const tr = scopedBrainTranscript(base, row.id);
    return tr ? { ...row, transcriptFile: tr.file, transcriptMtimeMs: tr.mtimeMs, transcriptSize: tr.size } : row;
  });
}

function scopedBrainTranscript(root: string, id: string): { file: string; mtimeMs: number; size: number } | undefined {
  let brainBase: string;
  try {
    brainBase = fs.realpathSync.native(path.join(root, 'brain'));
  } catch {
    return undefined;
  }
  const candidate = path.join(brainBase, id, '.system_generated', 'logs', 'transcript.jsonl');
  const st = safeLstat(candidate);
  if (!st || !st.isFile()) return undefined;
  try {
    const real = fs.realpathSync.native(candidate);
    return isInside(brainBase, real) ? { file: real, mtimeMs: st.mtimeMs, size: st.size } : undefined;
  } catch {
    return undefined;
  }
}

function tableColumns(conn: DatabaseSync, table: string): Set<string> | undefined {
  const rows = conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  if (!rows.length) return undefined;
  return new Set(rows.map((r) => (typeof r.name === 'string' ? r.name : '')).filter(Boolean));
}

function parseWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string') continue;
    const p = fileUriToPath(item);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * Antigravity CLI turns started with `--add-dir` may list temporary bridge or scratch folders ahead of the actual
 * workspace folder; prefer a real project folder over a managed-bridge or temp scratch folder when multiple URIs exist.
 */
function pickPrimaryWorkspace(paths: string[]): string | undefined {
  if (!paths.length) return undefined;
  const nonScratch = paths.find((p) => !/[\\/](?:managed-bridge|agentic-os-work-[a-f0-9]{16}|temp|work[\\/][a-f0-9]{16})[\\/]/i.test(p));
  return nonScratch ?? paths[0];
}
