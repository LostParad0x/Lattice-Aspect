import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentEvent, AgentState } from '../../shared/types.js';
import { isInside } from '../lib/paths.js';
import { capNativeText, cleanNativeTitle, loadReadOnlySqlite, NATIVE_ID_RE, parseNativeTimestamp, resolveWorktreeRepo, safeLstat, safeStat, summarizeNativeToolInput } from './native-worktree.js';

/**
 * Grok CLI (`agent` / `grok` 1.0.92) session store, read strictly read-only.
 * Layout inspected on this PC on 2026-11-23 (`~/.grok/sessions`):
 *   - Optional SQLite index: `~/.grok/sessions/session_search.sqlite` (`session_docs`: `session_id`, `cwd`,
 *     `updated_at`, `title`; no sign-in tables). The `content` column is never selected.
 *   - Per-session folders: `~/.grok/sessions/<url-encoded-cwd>/<uuid>/` containing plain JSON/JSONL files:
 *     - `summary.json`: `info.{id, cwd}`, `generated_title`, `created_at`, `updated_at`, `last_active_at`,
 *       `current_model_id`, `reasoning_effort`, `git_root_dir`, `sandbox_profile`, `session_kind`.
 *     - `chat_history.jsonl`: plain JSONL transcript (`system`, `user`, `reasoning`, `assistant`, `tool_result`).
 *
 * Safety and honesty rules:
 *  - Strictly read-only, bounded in folder count and file size. Symlinks and junctions leaving the store root are refused.
 *  - Only allow-listed metadata fields are kept from `summary.json` and `session_search.sqlite`.
 *  - `reasoning.encrypted_content` in `chat_history.jsonl` is never read or emitted; only plain `reasoning.summary` text
 *    is shown, and all text passes through `redactSecrets`.
 *  - The provider's `active_sessions.json` proves a matched terminal is open, but does not tell whether it is working.
 *    State still comes from file activity (`active` within 10 minutes, otherwise `ended`, `stateSource: 'file-activity'`).
 */

export interface GrokThread {
  id: string;
  cliOrigin?: boolean;
  title?: string;
  cwd?: string;
  repoRoot?: string;
  startedAt?: string;
  lastActivityAt?: string;
  model?: string;
  effort?: string;
  sandbox?: string;
  transcriptFile?: string;
  transcriptMtimeMs?: number;
  transcriptSize?: number;
}

export interface GrokParseMeta {
  title?: string;
  model?: string;
  effort?: string;
  startedAt?: string;
  firstUserText?: string;
}

const SEARCH_DB = 'session_search.sqlite';
const MAX_SUMMARY_BYTES = 1024 * 1024;
const MAX_CWD_DIRS = 200;
const MAX_SESSIONS_PER_CWD = 100;
const MAX_TOTAL_SESSIONS = 400;
const ACTIVE_WINDOW_MS = 10 * 60 * 1000;

interface SearchRow {
  id: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
}

interface SummaryMeta {
  id?: string;
  cwd?: string;
  repoRoot?: string;
  title?: string;
  startedAt?: string;
  lastActivityAt?: string;
  model?: string;
  effort?: string;
  sandbox?: string;
  cliOrigin?: boolean;
  unmarked?: boolean;
  fileMtimeMs?: number;
}

const searchCache = new Map<string, { key: string; rows: Map<string, SearchRow> }>();
const summaryCache = new Map<string, { mtimeMs: number; size: number; meta?: SummaryMeta }>();

/** Default Grok CLI sessions folder (`~/.grok/sessions`). */
export function defaultGrokSessionsDir(home: string): string {
  return path.join(home, '.grok', 'sessions');
}

/** Read Grok CLI sessions from `<root>` (`~/.grok/sessions`). Missing or unreadable stores return []. */
export function readGrokThreads(root: string | undefined): GrokThread[] {
  if (!root) return [];
  let base: string;
  try {
    base = fs.realpathSync.native(root);
    if (!fs.statSync(base).isDirectory()) return [];
  } catch {
    return [];
  }
  const index = readSearchIndex(base);
  const terminals = openGrokTerminals(base);
  const byId = new Map<string, GrokThread>();
  const seenSummaries = new Set<string>();

  const cwdDirs = plainSubdirs(base, base, MAX_CWD_DIRS);
  let total = 0;
  for (const cwdDir of cwdDirs) {
    if (total >= MAX_TOTAL_SESSIONS) break;
    const decodedCwd = decodeCwdDir(cwdDir.name);
    const sessionDirs = plainSubdirs(base, cwdDir.full, MAX_SESSIONS_PER_CWD);
    for (const sdir of sessionDirs) {
      if (total >= MAX_TOTAL_SESSIONS) break;
      if (!NATIVE_ID_RE.test(sdir.name)) continue;
      const id = sdir.name.toLowerCase();
      const summaryPath = path.join(sdir.full, 'summary.json');
      const chatPath = path.join(sdir.full, 'chat_history.jsonl');
      const summary = readSummary(base, summaryPath, seenSummaries);
      const chat = scopedPlainFile(base, chatPath);
      const indexed = index.get(id);
      if (!summary && !chat && !indexed) continue;

      const cwd = summary?.cwd ?? indexed?.cwd ?? decodedCwd;
      const repoRoot = normalizeDir(summary?.repoRoot) ?? (cwd ? resolveWorktreeRepo(cwd) : undefined);
      const title = summary?.title ?? indexed?.title;
      const lastActivityAt = maxIso(summary?.lastActivityAt, indexed?.updatedAt,
        summary?.fileMtimeMs !== undefined ? new Date(summary.fileMtimeMs).toISOString() : undefined, chat ? new Date(chat.mtimeMs).toISOString() : undefined);
      const prior = byId.get(id);
      const terminal = terminals.get(id);
      const cliOrigin = summary?.cliOrigin || (summary?.unmarked && terminal && decodedCwd && !path.relative(decodedCwd, terminal));

      byId.set(id, {
        id,
        ...(summary?.id === id && cliOrigin && summary.cwd && decodedCwd && !path.relative(decodedCwd, summary.cwd) && !prior ? { cliOrigin: true } : {}),
        ...(title ? { title } : {}),
        ...(cwd ? { cwd } : {}),
        ...(repoRoot && repoRoot !== cwd ? { repoRoot } : {}),
        ...(summary?.startedAt ? { startedAt: summary.startedAt } : {}),
        ...(lastActivityAt ? { lastActivityAt } : {}),
        ...(summary?.model ? { model: summary.model } : {}),
        ...(summary?.effort ? { effort: summary.effort } : {}),
        ...(summary?.sandbox ? { sandbox: summary.sandbox } : {}),
        ...(chat ? { transcriptFile: chat.file, transcriptMtimeMs: chat.mtimeMs, transcriptSize: chat.size } : {}),
      });
      total++;
    }
  }

  // Include any rows present only in session_search.sqlite (e.g., if a session folder was pruned).
  for (const [id, row] of index) {
    if (byId.has(id) || byId.size >= MAX_TOTAL_SESSIONS) continue;
    const repoRoot = row.cwd ? resolveWorktreeRepo(row.cwd) : undefined;
    byId.set(id, {
      id,
      ...(row.title ? { title: row.title } : {}),
      ...(row.cwd ? { cwd: row.cwd } : {}),
      ...(repoRoot ? { repoRoot } : {}),
      ...(row.updatedAt ? { lastActivityAt: row.updatedAt } : {}),
    });
  }

  for (const file of summaryCache.keys()) if (isInside(base, file) && !seenSummaries.has(file)) summaryCache.delete(file);
  return [...byId.values()].sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
}

/** Locate `chat_history.jsonl` for one Grok CLI session id, scoped strictly inside `root`. */
export function findGrokTranscript(root: string | undefined, sessionId: string): string | undefined {
  if (!root || !NATIVE_ID_RE.test(sessionId)) return undefined;
  const target = sessionId.toLowerCase();
  let base: string;
  try {
    base = fs.realpathSync.native(root);
    if (!fs.statSync(base).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  for (const cwdDir of plainSubdirs(base, base, MAX_CWD_DIRS)) {
    const candidate = path.join(cwdDir.full, target, 'chat_history.jsonl');
    const hit = scopedPlainFile(base, candidate);
    if (hit) return hit.file;
  }
  return undefined;
}

/** Honest state for a Grok CLI session: inferred from file activity only (no verified live-process oracle). */
export function grokState(thread: GrokThread, nowMs = Date.now()): { state: AgentState; stateSource: 'file-activity' } {
  const modifiedMs = Math.max(thread.lastActivityAt ? Date.parse(thread.lastActivityAt) : 0, thread.transcriptMtimeMs ?? 0);
  const age = modifiedMs > 0 ? Math.max(0, nowMs - modifiedMs) : Number.POSITIVE_INFINITY;
  return { state: age < ACTIVE_WINDOW_MS ? 'active' : 'ended', stateSource: 'file-activity' };
}

/** Parse one JSON record from Grok's `chat_history.jsonl` into AgentEvents. Never reads `encrypted_content`. */
export function parseGrokRecord(rec: any, offset: number, meta: GrokParseMeta): AgentEvent[] {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return [];
  const ev = (i: number, e: Omit<AgentEvent, 'id'>): AgentEvent => ({ id: `${offset}:${i}`, ...e });
  switch (rec.type) {
    case 'user': {
      // Synthetic records are Grok's internal bootstrap/reminder injections, not the user's prompt.
      if (typeof rec.synthetic_reason === 'string' && rec.synthetic_reason.trim()) return [];
      const text = extractGrokText(rec.content).trim();
      if (!text) return [];
      if (meta.firstUserText === undefined) meta.firstUserText = text;
      return [ev(0, { role: 'user', kind: 'text', ...capNativeText(text) })];
    }
    case 'reasoning': {
      // Never read or expose `encrypted_content`; emit only plain-text summary blocks if present.
      const text = extractGrokText(rec.summary).trim();
      return text ? [ev(0, { role: 'assistant', kind: 'thinking', ...capNativeText(text, 4000) })] : [];
    }
    case 'assistant': {
      if (typeof rec.model_id === 'string' && rec.model_id.trim()) meta.model = rec.model_id.trim();
      if (typeof rec.reasoning_effort === 'string' && rec.reasoning_effort.trim()) meta.effort = rec.reasoning_effort.trim();
      const out: AgentEvent[] = [];
      let i = 0;
      const text = extractGrokText(rec.content).trim();
      if (text) out.push(ev(i++, { role: 'assistant', kind: 'text', ...capNativeText(text) }));
      if (Array.isArray(rec.tool_calls)) {
        for (const tc of rec.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const name = typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : 'tool';
          const callId = typeof tc.id === 'string' ? tc.id : undefined;
          const summary = summarizeNativeToolInput(tc.arguments);
          out.push(ev(i++, { role: 'assistant', kind: 'tool_call', tool: { name, ...(callId ? { callId } : {}), ...(summary ? { summary: capNativeText(summary, 500).text } : {}) } }));
        }
      }
      return out;
    }
    case 'tool_result': {
      const text = extractGrokText(rec.content).trim();
      if (!text) return [];
      const callId = typeof rec.tool_call_id === 'string' ? rec.tool_call_id : undefined;
      return [ev(0, { role: 'tool', kind: 'tool_result', ...(callId ? { tool: { name: 'tool', callId } } : {}), ...capNativeText(text, 4000) })];
    }
    default:
      return [];
  }
}

/** Clear in-memory caches (for tests). */
export function clearGrokCache(): void {
  searchCache.clear();
  summaryCache.clear();
}

// ------------------------------------------------------------------ internals

function openGrokTerminals(base: string): Map<string, string | undefined> {
  const terminals = new Map<string, string | undefined>();
  // Read this exact provider sidecar only when the configured store has Grok's native layout.
  if (path.basename(base) !== 'sessions') return terminals;
  const providerHome = path.dirname(base);
  const file = scopedPlainFile(providerHome, path.join(providerHome, 'active_sessions.json'));
  if (!file || file.size > MAX_SUMMARY_BYTES) return terminals;
  try {
    const rows: unknown = JSON.parse(fs.readFileSync(file.file, 'utf8'));
    if (!Array.isArray(rows) || rows.length > MAX_TOTAL_SESSIONS) return terminals;
    for (const row of rows) {
      if (typeof row?.session_id !== 'string' || !NATIVE_ID_RE.test(row.session_id)) continue;
      const id = row.session_id.toLowerCase();
      const cwd = typeof row.cwd === 'string' ? normalizeDir(row.cwd) : undefined;
      const opened = parseNativeTimestamp(row.opened_at);
      if (terminals.has(id) || !cwd || !opened || Date.parse(opened) > Date.now() ||
          !Number.isSafeInteger(row.pid) || row.pid <= 0 || row.pid > 0x7fff_ffff) {
        terminals.set(id, undefined);
        continue;
      }
      // Signal zero checks existence and does not signal, stop or take ownership of the terminal.
      try { process.kill(row.pid, 0); terminals.set(id, cwd); }
      catch { terminals.set(id, undefined); }
    }
  } catch { terminals.clear(); }
  return terminals;
}

function readSearchIndex(base: string): Map<string, SearchRow> {
  const dbFile = path.join(base, SEARCH_DB);
  const st = safeLstat(dbFile);
  if (!st || !st.isFile()) return new Map();
  try {
    if (!isInside(base, fs.realpathSync.native(dbFile))) return new Map();
  } catch {
    return new Map();
  }
  const wal = safeStat(`${dbFile}-wal`);
  const key = `${st.mtimeMs}|${st.size}|${wal?.mtimeMs ?? 0}|${wal?.size ?? 0}`;
  const hit = searchCache.get(dbFile);
  if (hit?.key === key) return hit.rows;

  const sqlite = loadReadOnlySqlite();
  if (!sqlite) return new Map();
  let conn: DatabaseSync | undefined;
  try {
    conn = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    const cols = tableColumns(conn, 'session_docs');
    if (!cols || !cols.has('session_id')) {
      searchCache.set(dbFile, { key, rows: new Map() });
      return new Map();
    }
    const selectCols = (['session_id', 'cwd', 'updated_at', 'title'] as const).filter((c) => cols.has(c));
    const order = cols.has('updated_at') ? ' ORDER BY updated_at DESC' : '';
    const rows = new Map<string, SearchRow>();
    for (const r of conn.prepare(`SELECT ${selectCols.join(', ')} FROM session_docs${order} LIMIT ${MAX_TOTAL_SESSIONS}`).all() as Array<Record<string, unknown>>) {
      const id = typeof r.session_id === 'string' && NATIVE_ID_RE.test(r.session_id) ? r.session_id.toLowerCase() : undefined;
      if (!id) continue;
      const cwd = typeof r.cwd === 'string' && r.cwd.trim() ? normalizeDir(r.cwd) : undefined;
      const title = typeof r.title === 'string' && r.title.trim() ? cleanNativeTitle(r.title) : undefined;
      const updatedAt = parseNativeTimestamp(r.updated_at);
      rows.set(id, { id, ...(cwd ? { cwd } : {}), ...(title ? { title } : {}), ...(updatedAt ? { updatedAt } : {}) });
    }
    searchCache.set(dbFile, { key, rows });
    return rows;
  } catch {
    return hit?.rows ?? new Map();
  } finally {
    try {
      conn?.close();
    } catch {
      // already closed
    }
  }
}

function readSummary(base: string, file: string, seen: Set<string>): SummaryMeta | undefined {
  const checked = scopedPlainFile(base, file);
  if (!checked || checked.size > MAX_SUMMARY_BYTES) return undefined;
  seen.add(checked.file);
  const hit = summaryCache.get(checked.file);
  if (hit && hit.mtimeMs === checked.mtimeMs && hit.size === checked.size) return hit.meta;
  let meta: SummaryMeta | undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(checked.file, 'utf8'));
    meta = pickSummary(raw);
    if (meta) meta.fileMtimeMs = checked.mtimeMs;
  } catch {
    if (hit?.meta) meta = { ...hit.meta, cliOrigin: undefined, unmarked: undefined, fileMtimeMs: checked.mtimeMs };
  }
  summaryCache.set(checked.file, { mtimeMs: checked.mtimeMs, size: checked.size, meta });
  return meta;
}

/** Keep only allow-listed metadata fields from Grok's `summary.json`. */
function pickSummary(raw: unknown): SummaryMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const info = r.info && typeof r.info === 'object' && !Array.isArray(r.info) ? (r.info as Record<string, unknown>) : undefined;
  const id = typeof info?.id === 'string' && NATIVE_ID_RE.test(info.id) ? info.id.toLowerCase() : undefined;
  const cwd = typeof info?.cwd === 'string' && info.cwd.trim() ? normalizeDir(info.cwd) : undefined;
  const repoRoot = typeof r.git_root_dir === 'string' && r.git_root_dir.trim() ? normalizeDir(r.git_root_dir) : undefined;
  const title = typeof r.generated_title === 'string' && r.generated_title.trim() ? cleanNativeTitle(r.generated_title) : undefined;
  const startedAt = parseNativeTimestamp(r.created_at);
  const lastActivityAt = maxIso(parseNativeTimestamp(r.last_active_at), parseNativeTimestamp(r.updated_at), startedAt);
  const model = typeof r.current_model_id === 'string' && r.current_model_id.trim() ? r.current_model_id.trim() : undefined;
  const effort = typeof r.reasoning_effort === 'string' && r.reasoning_effort.trim() ? r.reasoning_effort.trim() : undefined;
  const sandbox = typeof r.sandbox_profile === 'string' && r.sandbox_profile.trim() ? r.sandbox_profile.trim() : undefined;
  return {
    ...(id ? { id } : {}),
    ...(cwd ? { cwd } : {}),
    ...(repoRoot ? { repoRoot } : {}),
    ...(title ? { title } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(lastActivityAt ? { lastActivityAt } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(r.session_kind === 'headless' ? { cliOrigin: true } : r.session_kind === undefined ? { unmarked: true } : {}),
  };
}

function extractGrokText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    const o = b as Record<string, unknown>;
    if (typeof o.text === 'string' && o.text) parts.push(o.text);
  }
  return parts.join('\n');
}

function tableColumns(conn: DatabaseSync, table: string): Set<string> | undefined {
  const rows = conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  if (!rows.length) return undefined;
  return new Set(rows.map((r) => (typeof r.name === 'string' ? r.name : '')).filter(Boolean));
}

function plainSubdirs(base: string, dir: string, limit: number): Array<{ name: string; full: string }> {
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ name: string; full: string }> = [];
  for (const e of ents) {
    if (out.length >= limit) break;
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    try {
      const real = fs.realpathSync.native(full);
      if (isInside(base, real)) out.push({ name: e.name, full: real });
    } catch {
      // skip unreadable or broken link
    }
  }
  return out;
}

function scopedPlainFile(base: string, file: string): { file: string; mtimeMs: number; size: number } | undefined {
  const st = safeLstat(file);
  if (!st || !st.isFile()) return undefined;
  try {
    const real = fs.realpathSync.native(file);
    return isInside(base, real) ? { file: real, mtimeMs: st.mtimeMs, size: st.size } : undefined;
  } catch {
    return undefined;
  }
}

function decodeCwdDir(name: string): string | undefined {
  try {
    const decoded = decodeURIComponent(name);
    return normalizeDir(decoded);
  } catch {
    return undefined;
  }
}

function normalizeDir(p: string | undefined): string | undefined {
  if (!p) return undefined;
  const trimmed = p.trim();
  if (!trimmed) return undefined;
  // Preserve Windows drive paths with backslashes and strip trailing slash unless drive root.
  const normalized = /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed.replace(/\//g, '\\').replace(/\\+$/, (m, off) => (off <= 2 ? '\\' : '')) : trimmed.replace(/\/+$/, '') || '/';
  return normalized;
}

function maxIso(...values: Array<string | undefined>): string | undefined {
  let best: string | undefined;
  for (const v of values) {
    if (v && (!best || v > best)) best = v;
  }
  return best;
}
