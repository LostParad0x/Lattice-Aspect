import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from './redact.js';

/**
 * Shared read-only helpers for native session store readers (Antigravity, Grok).
 * Kept free of imports from transcripts.ts so transcript parsing has no circular dependency.
 */

export const NATIVE_ID_RE = /^[0-9a-f][0-9a-f-]{7,63}$/i;
const MAX_GIT_FILE_BYTES = 4096;
const TEXT_CAP = 12_000;

let sqliteModule: { DatabaseSync: typeof DatabaseSync } | null | undefined;

/** node:sqlite is flagged experimental in Node 22; drop its one-time warning as codex-index.ts does. */
export function loadReadOnlySqlite(): { DatabaseSync: typeof DatabaseSync } | null {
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

/** One-line title, secrets redacted, at most 200 characters. */
export function cleanNativeTitle(s: string): string {
  const t = redactSecrets(s.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim());
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
}

/** Redact and cap transcript text to the same bound as Claude and Codex transcripts. */
export function capNativeText(text: string, max = TEXT_CAP): { text: string; truncated?: boolean } {
  const clean = redactSecrets(text);
  return clean.length > max ? { text: clean.slice(0, max) + '…', truncated: true } : { text: clean };
}

/** Convert a file:/// URI (including percent-encoded Windows drive letters like file:///c%3A/...) into a local path. */
export function fileUriToPath(raw: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (!/^file:\/\//i.test(s)) return undefined;
  try {
    const u = new URL(s);
    if (u.protocol !== 'file:') return undefined;
    // On non-Windows hosts or mixed test fixtures, normalize Windows file:///C:/... URIs cleanly as well.
    if (/^\/[A-Za-z](?:%3A|:)(?:\/|$)/i.test(u.pathname)) {
      const decoded = decodeURIComponent(u.pathname.slice(1));
      return decoded.replace(/\//g, '\\');
    }
    return fileURLToPath(u);
  } catch {
    return undefined;
  }
}

/** Parse a timestamp in ISO, SQLite datetime (`YYYY-MM-DD HH:MM:SS.fff+00:00`), or Unix seconds/ms into ISO, or undefined. */
export function parseNativeTimestamp(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Values below 1e12 are Unix seconds; above are Unix milliseconds.
    const ms = raw < 1e12 ? raw * 1000 : raw;
    if (ms > 0 && ms < 8.64e15) return new Date(ms).toISOString();
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (!s || s.startsWith('0001-01-01')) return undefined;
  // Normalize SQLite/Go UTC timestamps like "2026-11-23 17:55:45.4346318+00:00" to standard ISO-8601.
  const isoLike = s.includes('T') ? s : s.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T');
  const ms = Date.parse(isoLike);
  if (!Number.isFinite(ms) || ms <= 0 || ms >= 8.64e15) return undefined;
  return new Date(ms).toISOString();
}

const worktreeCache = new Map<string, { mtimeMs: number; size: number; repoRoot?: string }>();

/**
 * If `dir` is a linked git worktree (its `.git` entry is a plain file with `gitdir: <repo>/.git/worktrees/<name>`),
 * return `<repo>`. Strictly read-only, bounded to 4 KiB, never runs git. Cached by `.git` mtime and size.
 */
export function resolveWorktreeRepo(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const dotGit = path.join(dir, '.git');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dotGit);
    if (!st.isFile() || st.size === 0 || st.size > MAX_GIT_FILE_BYTES) return undefined;
  } catch {
    return undefined;
  }
  const hit = worktreeCache.get(dotGit);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.repoRoot;
  let repoRoot: string | undefined;
  try {
    const text = fs.readFileSync(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/im.exec(text);
    if (m) {
      const target = m[1]!.trim();
      const resolved = path.isAbsolute(target) ? path.normalize(target) : path.resolve(dir, target);
      const parts = resolved.split(/[\\/]+/);
      let idx = -1;
      for (let i = parts.length - 1; i > 0; i--) {
        if (parts[i]!.toLowerCase() === 'worktrees' && parts[i - 1]!.toLowerCase() === '.git') {
          idx = i;
          break;
        }
      }
      if (idx > 1) {
        const prefix = parts.slice(0, idx - 1);
        const candidate = /^[A-Za-z]:$/.test(prefix[0] ?? '') ? `${prefix[0]}\\${prefix.slice(1).join('\\')}` : prefix.join(path.sep) || path.sep;
        if (candidate && candidate !== dir) repoRoot = candidate;
      }
    }
  } catch {
    repoRoot = undefined;
  }
  if (worktreeCache.size > 500) worktreeCache.clear();
  worktreeCache.set(dotGit, { mtimeMs: st.mtimeMs, size: st.size, repoRoot });
  return repoRoot;
}

/** Short human summary of a tool call's argument object or JSON string. */
export function summarizeNativeToolInput(input: unknown): string {
  if (typeof input === 'string') {
    const s = input.trim();
    if (s.startsWith('{')) {
      try {
        return summarizeNativeToolInput(JSON.parse(s));
      } catch {
        return s;
      }
    }
    return s;
  }
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  for (const k of ['CommandLine', 'command', 'cmd', 'Path', 'TargetFile', 'file_path', 'path', 'AbsolutePath', 'SearchPath', 'Query', 'query', 'url', 'focus', 'description', 'prompt']) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(' ');
  }
  try {
    return JSON.stringify(o);
  } catch {
    return '';
  }
}

export function safeStat(p: string): fs.Stats | undefined {
  try {
    return fs.statSync(p);
  } catch {
    return undefined;
  }
}

export function safeLstat(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}
