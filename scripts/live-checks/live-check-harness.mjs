// Shared isolated harness for Lattice Aspect Provider V3 live checks (`scripts/live-checks/check-*.mjs`).
//
// Design guarantees:
//   - Drives the REAL production path: `createContext` -> `ManagedSessions` -> `ProviderV3Facade` -> V3 driver
//     with `LATTICE_NATIVE_PROVIDER_V3=on` and `runtimeHost: false` (Option B).
//   - Accepts `--workdir`, `--project`, and `--scratch-vault` ONLY strictly inside canonical `os.tmpdir()`
//     (refusing `os.tmpdir()` itself, `..` traversal, symlink/junction escapes, repo root, home dir, real vaults).
//   - Marks every directory created by this run with `.lattice-live-check-marker.json` containing `{ runId, ... }`.
//     Refuses pre-existing directories that lack a matching `runId` marker before creating, modifying, or deleting.
//   - Deletes ONLY marker-verified directories in this run's `createdDirs` set, on PASS, FAIL, thrown error, or signal.
//   - Enforces a true hard-stop deadline (bounded grace slice, unconditional PID-tree kill via `taskkill /PID /T /F`
//     on Windows or `kill(-pid, 'SIGKILL')` on POSIX — NEVER by image name per Rule 5 — and forced `exit(124)`).
//   - Enforces an explicit process cap (`DEFAULT_MAX_PROCESSES = 8`, hard ceiling `16`, throws `PROCESS_CAP_EXCEEDED`).
//   - Enforces a real `--max-turns` hard cap (`MAX_TURNS_EXCEEDED` thrown BEFORE dispatching any turn).
//   - Scans serialized output JSON for common secret/credential patterns (`assertNoSecretsInReport`) before printing.
//   - Strips inherited `CLAUDE*` and `ANTHROPIC*` environment variables before starting any CLI (logging only variable
//     names, never values, and restoring on close) so nested agent shells cannot interfere with live checks.
//   - Reports `leftInProviderStore` (session id, native id, provider store folder/path) on every FAIL report.
//   - NEVER creates a second `CODEX_HOME` or `CLAUDE_CONFIG_DIR` (Requirement #6) and NEVER reads credentials (Rule 3).

import { ChildProcess, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const APPROVAL_FLAG = '--i-have-robins-ok';
export const MARKER_FILENAME = '.lattice-live-check-marker.json';
export const DEFAULT_HARD_TIMEOUT_MS = 180_000;
export const MIN_HARD_TIMEOUT_MS = 5_000;
export const MAX_HARD_TIMEOUT_MS = 300_000;
export const DEFAULT_HARD_STOP_GRACE_MS = 1_500;
export const DEFAULT_MAX_PROCESSES = 8;
export const HARD_MAX_PROCESSES = 16;
export const TIMEOUT_EXIT_CODE = 124;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

const TERMINAL_EXECUTIONS = new Set(['finished', 'failed', 'interrupted', 'unknown', 'cancelled']);
const BUDGET_WRAPPED = Symbol('latticeLiveCheckTurnBudgetWrapped');

function codedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function stripExtendedPrefix(p) {
  if (process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`;
  if (p.startsWith('\\\\?\\')) return p.slice(4);
  return p;
}

function realpathClean(p) {
  const resolved = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
  return stripExtendedPrefix(resolved);
}

function normalizeForCompare(p) {
  let resolved = stripExtendedPrefix(path.resolve(p));
  const root = path.parse(resolved).root;
  while (resolved.length > root.length && (resolved.endsWith('\\') || resolved.endsWith('/'))) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(child, parent) {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isStrictChild(child, parent) {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(child));
  return rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function tryLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err && typeof err === 'object' && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return null;
    }
    throw err;
  }
}

function compactTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function isDirectRun(metaUrl) {
  const arg = process.argv[1];
  if (!arg) return false;
  const selfPath = fileURLToPath(metaUrl);
  const normArg = normalizeForCompare(arg);
  const normSelf = normalizeForCompare(selfPath);
  if (normArg === normSelf) return true;
  try {
    return normalizeForCompare(realpathClean(arg)) === normalizeForCompare(realpathClean(selfPath));
  } catch {
    return false;
  }
}

export function encodeClaudeProjectDirName(projectDir) {
  return path.resolve(projectDir).replace(/[^A-Za-z0-9]/g, '-');
}

const INHERITED_PROVIDER_ENV_RE = /^(?:CLAUDE|ANTHROPIC)/i;

/**
 * Strips inherited `CLAUDE*` and `ANTHROPIC*` environment variables from `env` before starting a live CLI,
 * returning ONLY the sorted variable names (NEVER values) plus an idempotent `restore()` function.
 */
export function stripInheritedClaudeAnthropicEnv(env = process.env) {
  const saved = new Map();
  const strippedNames = Object.keys(env)
    .filter((key) => INHERITED_PROVIDER_ENV_RE.test(key))
    .sort();
  for (const key of strippedNames) {
    saved.set(key, env[key]);
    delete env[key];
  }
  let restored = false;
  return {
    strippedNames,
    restore() {
      if (restored) return;
      restored = true;
      for (const [key, val] of saved.entries()) {
        if (val === undefined) delete env[key];
        else env[key] = val;
      }
    },
  };
}

/**
 * Builds a structured provider-store artifact record for `leftInProviderStore` on FAIL reports.
 */
export function describeProviderStoreArtifact({
  provider,
  sessionId = null,
  nativeId = null,
  title = null,
  projectDir = null,
  storeFolder = null,
  transcriptPath = null,
  note = null,
}) {
  const prov = typeof provider === 'string' && provider.trim() ? provider.trim().toLowerCase() : 'unknown';
  let encodedProjectDir = null;
  let resolvedStoreFolder = typeof storeFolder === 'string' && storeFolder.trim() ? storeFolder.trim() : null;
  let resolvedTranscriptPath = typeof transcriptPath === 'string' && transcriptPath.trim() ? transcriptPath.trim() : null;

  if (prov === 'claude') {
    encodedProjectDir = projectDir ? encodeClaudeProjectDirName(projectDir) : null;
    if (!resolvedStoreFolder) {
      resolvedStoreFolder = encodedProjectDir
        ? path.join(os.homedir(), '.claude', 'projects', encodedProjectDir)
        : path.join(os.homedir(), '.claude', 'projects');
    }
    if (!resolvedTranscriptPath && encodedProjectDir && nativeId) {
      resolvedTranscriptPath = path.join(resolvedStoreFolder, `${nativeId}.jsonl`);
    }
  } else if (prov === 'codex') {
    if (!resolvedStoreFolder) {
      resolvedStoreFolder = path.join(os.homedir(), '.codex', 'sessions');
    }
  } else if (prov === 'antigravity') {
    if (!resolvedStoreFolder) {
      resolvedStoreFolder = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    }
  }

  return {
    provider: prov,
    sessionId: sessionId ? String(sessionId) : null,
    nativeId: nativeId ? String(nativeId) : null,
    title: title ? String(title) : null,
    ...(encodedProjectDir ? { encodedProjectDir } : {}),
    storeFolder: resolvedStoreFolder,
    ...(resolvedTranscriptPath ? { transcriptPath: resolvedTranscriptPath } : {}),
    ...(note ? { note: String(note) } : {}),
  };
}

export function generateFreshRunId(checkSlug = 'check') {
  const slug = String(checkSlug).replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'check';
  return `${slug}-${compactTimestamp()}-${crypto.randomBytes(8).toString('hex')}`;
}

export function generateFreshRunDir(checkSlug = 'check', tmpDir = os.tmpdir()) {
  const slug = String(checkSlug).replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'check';
  const canonicalTmp = realpathClean(path.resolve(tmpDir));
  const folderName = `lattice-live-${slug}-${compactTimestamp()}-${crypto.randomBytes(6).toString('hex')}`;
  return path.join(canonicalTmp, folderName);
}

export function createRunIdentity(checkSlug = 'check', codewordPrefix = 'TOKEN') {
  const slug = String(checkSlug).replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'check';
  const prefix = String(codewordPrefix).replace(/[^A-Z0-9_]/gi, '_').toUpperCase() || 'TOKEN';
  const createdAt = new Date().toISOString();
  const shortTag = crypto.randomBytes(4).toString('hex');
  const runId = `${slug}-${compactTimestamp(new Date(createdAt))}-${crypto.randomBytes(8).toString('hex')}`;
  const keyPrefix = `lc-${slug}-${crypto.randomBytes(6).toString('hex')}`;
  const codeword = `${prefix}_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const sessionTitleSuffix = `[run ${shortTag}]`;
  const ephemeralKey = crypto.randomBytes(24).toString('hex');
  return {
    runId,
    createdAt,
    shortTag,
    keyPrefix,
    codeword,
    sessionTitleSuffix,
    ephemeralKey,
    makeKey: (step) => `${keyPrefix}-${step}-${crypto.randomBytes(3).toString('hex')}`,
  };
}

/**
 * Resolves `targetPath` via `fs.realpathSync` on the target or its nearest existing ancestor and verifies
 * the canonical path is STRICTLY inside canonical `tmpDir` (`os.tmpdir()` by default).
 *
 * Refuses:
 *   - `os.tmpdir()` itself (must be a child directory strictly inside `os.tmpdir()`)
 *   - Any path outside `os.tmpdir()` (real vault, `C:\Dev`, `os.homedir()`, repo root, provider stores, other drives)
 *   - `..` traversals, junctions, symlinks, or dangling symlinks escaping `os.tmpdir()`
 *   - Existing symlinks/junctions at `targetPath` itself
 */
export function assertStrictTmpPath(targetPath, { label = '--workdir', tmpDir = os.tmpdir() } = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '' || targetPath.includes('\0')) {
    throw codedError(`Refused invalid ${label}: path must be a non-empty string without NUL bytes.`, 'INVALID_PATH');
  }
  const raw = targetPath.trim();
  if (process.platform === 'win32' && (raw.startsWith('\\\\.\\') || raw.startsWith('\\\\?\\'))) {
    throw codedError(`Refused unsafe ${label} '${raw}': Windows device/extended paths are not allowed.`, 'PATH_OUTSIDE_TMPDIR');
  }

  const canonicalTmp = realpathClean(path.resolve(tmpDir));
  const resolved = path.resolve(raw);

  // If the target itself exists, reject symlinks/junctions outright before canonicalizing.
  const leafStat = tryLstat(resolved);
  if (leafStat && leafStat.isSymbolicLink()) {
    throw codedError(
      `Refused unsafe ${label} '${resolved}': path is a symbolic link or junction.`,
      'SYMLINK_NOT_ALLOWED',
    );
  }

  // Walk upward to the nearest existing ancestor so non-existent leaf dirs are canonicalized safely
  // and symlink/junction ancestors pointing outside `os.tmpdir()` cannot escape.
  let probe = resolved;
  const trailing = [];
  for (;;) {
    const st = tryLstat(probe);
    if (st) {
      let canonicalAncestor;
      try {
        canonicalAncestor = realpathClean(probe);
      } catch (err) {
        throw codedError(
          `Refused unsafe ${label} '${resolved}': broken or unreadable symlink/ancestor '${probe}' (${err instanceof Error ? err.message : String(err)}).`,
          'SYMLINK_ESCAPE_OR_BROKEN',
        );
      }
      for (const seg of trailing) {
        if (!seg || seg === '.' || seg === '..') {
          throw codedError(`Refused unsafe ${label} '${resolved}': invalid path segment '${seg}'.`, 'PATH_OUTSIDE_TMPDIR');
        }
      }
      const canonicalTarget = trailing.length > 0 ? path.join(canonicalAncestor, ...trailing) : canonicalAncestor;

      if (path.dirname(canonicalTarget) === canonicalTarget) {
        throw codedError(`Refused unsafe ${label} '${canonicalTarget}': cannot be a filesystem root.`, 'PATH_OUTSIDE_TMPDIR');
      }
      if (normalizeForCompare(canonicalTarget) === normalizeForCompare(canonicalTmp)) {
        throw codedError(
          `Refused unsafe ${label} '${canonicalTarget}': cannot be os.tmpdir() itself; must be a child folder strictly inside '${canonicalTmp}'.`,
          'PATH_OUTSIDE_TMPDIR',
        );
      }
      if (!isStrictChild(canonicalTarget, canonicalTmp)) {
        throw codedError(
          `Refused unsafe ${label} '${canonicalTarget}': live-check paths must be strictly inside os.tmpdir() ('${canonicalTmp}').`,
          'PATH_OUTSIDE_TMPDIR',
        );
      }

      // Belt-and-suspenders protection even if TEMP/TMP were pointed at a sensitive directory.
      const canonicalHome = (() => {
        try { return realpathClean(os.homedir()); } catch { return path.resolve(os.homedir()); }
      })();
      const canonicalRepo = (() => {
        try { return realpathClean(REPO_ROOT); } catch { return REPO_ROOT; }
      })();
      if (normalizeForCompare(canonicalTarget) === normalizeForCompare(canonicalHome)) {
        throw codedError(`Refused unsafe ${label} '${canonicalTarget}': cannot be the user home directory.`, 'PATH_OUTSIDE_TMPDIR');
      }
      if (isSameOrInside(canonicalTarget, canonicalRepo)) {
        throw codedError(`Refused unsafe ${label} '${canonicalTarget}': live checks must run outside the repository checkout.`, 'PATH_OUTSIDE_TMPDIR');
      }
      for (const storeName of ['.codex', '.claude', '.gemini']) {
        const storeDir = path.join(canonicalHome, storeName);
        if (isSameOrInside(canonicalTarget, storeDir)) {
          throw codedError(`Refused unsafe ${label} '${canonicalTarget}': must never live inside provider store '${storeDir}'.`, 'PATH_OUTSIDE_TMPDIR');
        }
      }

      return canonicalTarget;
    }

    const parent = path.dirname(probe);
    if (parent === probe) {
      throw codedError(
        `Refused unsafe ${label} '${resolved}': no existing ancestor resolved inside os.tmpdir() ('${canonicalTmp}').`,
        'PATH_OUTSIDE_TMPDIR',
      );
    }
    trailing.unshift(path.basename(probe));
    probe = parent;
  }
}

export function assertSafeWorkdir(workdir, opts = {}) {
  return assertStrictTmpPath(workdir, { label: opts.label ?? '--workdir', tmpDir: opts.tmpDir ?? os.tmpdir() });
}

const SINGLE_PATH_KEYS = new Set([
  'path',
  'file_path',
  'filePath',
  'file',
  'notebook_path',
  'notebookPath',
  'target',
  'target_path',
  'targetPath',
  'destination',
  'dest',
  'source_path',
  'sourcePath',
  'old_path',
  'new_path',
  'filename',
  'fileName',
  'uri',
  'folder',
  'dir',
  'directory',
]);

const ARRAY_PATH_KEYS = new Set([
  'paths',
  'files',
  'targets',
  'writableRoots',
  'roots',
  'read',
  'write',
]);

const CWD_KEYS = new Set([
  'cwd',
  'workingDirectory',
  'working_directory',
  'workdir',
]);

const COMMAND_KEYS = new Set([
  'command',
  'cmd',
  'argv',
]);

const NESTED_CONTAINER_KEYS = new Set([
  'args',
  'input',
  'params',
  'payload',
  'permissions',
  'fileSystem',
  'filesystem',
  'fs',
]);

const POSIX_ROOT_RE = /^\/(?:etc|usr|var|tmp|home|root|opt|bin|sbin|dev|proc|sys|mnt|media|private|Users|Volumes|Library|Applications)(?:\/|$)/;
const REDIR_OP_RE = /^(?:\d?>?>|<|&>|&>>)$/;
const LEADING_REDIR_RE = /^(?:\d?>>|\d?>|<|&>>|&>)(.+)$/;

function cleanExtractedToken(raw) {
  let s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  while (s.length > 1 && /[,;:)\]]$/.test(s)) {
    s = s.slice(0, -1);
  }
  if (s.length > 2 && s.endsWith('.') && !s.endsWith('..') && !/[\\/]\.$/.test(s)) {
    s = s.slice(0, -1);
  }
  return s;
}

function normalizeCandidatePathString(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function looksLikePathToken(token) {
  if (!token || /^(?:https?|wss?|mailto|data):/i.test(token)) return false;
  if (/^[A-Za-z]:[\\/]/.test(token)) return true;
  if (/^\\\\/.test(token)) return true;
  if (/^~(?:[\\/]|$)/.test(token)) return true;
  if (POSIX_ROOT_RE.test(token) || /^\/[^/\s]+\//.test(token)) return true;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(token)) return true;
  if (/^\.\.?[\\/]/.test(token)) return true;
  if (token.includes('\\')) return true;
  // Relative POSIX-style subpaths (avoid single-token Windows /flag switches).
  if (token.includes('/') && !/^\/[A-Za-z0-9_-]+$/.test(token)) return true;
  return false;
}

function tokenizeCommandString(cmd) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) {
        const next = cmd[i + 1];
        if (next === '"' || next === '\\') {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    if (ch === ';' || ch === '|') {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      if (current) {
        tokens.push(current);
        current = '';
      }
      i += 1;
      continue;
    }
    if (ch === '>' || ch === '<') {
      if (current && !/^\d+$/.test(current) && current !== '&') {
        tokens.push(current);
        current = '';
      }
      current += ch;
      if (ch === '>' && cmd[i + 1] === '>') {
        current += '>';
        i += 1;
      }
      tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function extractPathsFromCommand(commandVal, source, out) {
  const rawTokens = Array.isArray(commandVal)
    ? commandVal.filter((x) => typeof x === 'string')
    : (typeof commandVal === 'string' ? tokenizeCommandString(commandVal) : []);
  let expectRedirTarget = false;
  for (let i = 0; i < rawTokens.length; i += 1) {
    const raw = rawTokens[i].trim();
    if (!raw) continue;
    if (REDIR_OP_RE.test(raw)) {
      expectRedirTarget = true;
      continue;
    }
    if (expectRedirTarget) {
      expectRedirTarget = false;
      const target = cleanExtractedToken(raw);
      if (target) out.push({ source, raw: target });
      continue;
    }
    const redirMatch = LEADING_REDIR_RE.exec(raw);
    if (redirMatch) {
      const target = cleanExtractedToken(redirMatch[1]);
      if (target) out.push({ source, raw: target });
      continue;
    }
    const eqIdx = raw.indexOf('=');
    if (eqIdx > 0 && raw.startsWith('-')) {
      const val = cleanExtractedToken(raw.slice(eqIdx + 1));
      if (looksLikePathToken(val)) {
        out.push({ source, raw: val });
        continue;
      }
    }
    const cleaned = cleanExtractedToken(raw);
    if (looksLikePathToken(cleaned)) {
      out.push({ source, raw: cleaned });
    }
  }
}

function extractEmbeddedPathsFromText(text, source, out) {
  if (typeof text !== 'string' || !text.trim()) return;
  const patterns = [
    /\bfile:\/\/[^\s"'`<>|;,)]+/gi,
    /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"'`<>|;,)]+/g,
    /\\\\[?.]?[\\/]?[^\s"'`<>|;,)]+/g,
    /(?:^|[\s"'`(=])(~(?:[\\/][^\s"'`<>|;,)]*))/g,
    /(?:^|[\s"'`(=])(\/(?:[^\s"'`<>|;,)/]+\/)+[^\s"'`<>|;,)]*)/g,
    /(?:^|[\s"'`(=])(\/(?:etc|usr|var|tmp|home|root|opt|bin|sbin|dev|proc|sys|mnt|private|Users|Volumes)(?:\/[^\s"'`<>|;,)]*)?)(?=$|[\s"'`),;:])/g,
    /(?:^|[\s"'`(=])((?:[^\s"'`<>|;,)]*[\\/])?\.\.(?:[\\/][^\s"'`<>|;,)]*)*)(?=$|[\s"'`),;:<>|])/g,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const captured = match[1] ?? match[0];
      const cleaned = cleanExtractedToken(captured);
      if (cleaned) {
        const normalized = normalizeCandidatePathString(cleaned);
        if (normalized) out.push({ source, raw: normalized });
      }
    }
  }
}

/**
 * Resolves `rawPath` canonically through `fs.realpathSync` on the target or its nearest existing ancestor.
 * Refuses NUL bytes, Windows device/extended paths, `~` home paths, dangling/broken symlinks, and leaf symlinks/junctions.
 */
export function resolveCanonicalPathWithNearestAncestor(rawPath, { baseDir } = {}) {
  const normalized = normalizeCandidatePathString(rawPath);
  if (!normalized || normalized.includes('\0')) {
    return { ok: false, code: 'INVALID_PATH', reason: 'Path must be a non-empty string without NUL bytes.' };
  }
  if (normalized === '~' || normalized.startsWith('~/') || normalized.startsWith('~\\')) {
    return { ok: false, code: 'PATH_OUTSIDE_ALLOWED_ROOTS', reason: `Home-relative path '${normalized}' is refused.` };
  }
  if (process.platform === 'win32' && (normalized.startsWith('\\\\.\\') || normalized.startsWith('\\\\?\\'))) {
    return { ok: false, code: 'PATH_OUTSIDE_ALLOWED_ROOTS', reason: `Windows device/extended path '${normalized}' is refused.` };
  }
  if (process.platform === 'win32' && /^[A-Za-z]:(?![\\/])/.test(normalized)) {
    return { ok: false, code: 'PATH_OUTSIDE_ALLOWED_ROOTS', reason: `Windows drive-relative path '${normalized}' is refused.` };
  }
  // On Windows, a POSIX root path like '/etc/passwd' must never silently resolve inside baseDir.
  const isPosixAbsOnWin = process.platform === 'win32' && normalized.startsWith('/') && !normalized.startsWith('//');
  const isAbs = path.isAbsolute(normalized) || isPosixAbsOnWin;
  if (!isAbs && (typeof baseDir !== 'string' || !baseDir.trim())) {
    return { ok: false, code: 'RELATIVE_PATH_NO_BASE', reason: `Relative path '${normalized}' cannot be resolved without baseDir.` };
  }
  const resolved = isAbs ? path.resolve(normalized) : path.resolve(baseDir, normalized);

  const leafStat = tryLstat(resolved);
  if (leafStat && leafStat.isSymbolicLink()) {
    return { ok: false, code: 'SYMLINK_NOT_ALLOWED', reason: `Path '${resolved}' is a symbolic link or junction.` };
  }

  let probe = resolved;
  const trailing = [];
  for (;;) {
    const st = tryLstat(probe);
    if (st) {
      let canonicalAncestor;
      try {
        canonicalAncestor = realpathClean(probe);
      } catch (err) {
        return {
          ok: false,
          code: 'SYMLINK_ESCAPE_OR_BROKEN',
          reason: `Unreadable or broken symlink/ancestor '${probe}': ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      for (const seg of trailing) {
        if (!seg || seg === '.' || seg === '..') {
          return { ok: false, code: 'PATH_OUTSIDE_ALLOWED_ROOTS', reason: `Invalid path segment '${seg}'.` };
        }
      }
      const canonicalPath = trailing.length > 0 ? path.join(canonicalAncestor, ...trailing) : canonicalAncestor;
      return { ok: true, canonicalPath };
    }
    const parent = path.dirname(probe);
    if (parent === probe) {
      return { ok: false, code: 'PATH_OUTSIDE_ALLOWED_ROOTS', reason: `No existing ancestor found for '${resolved}'.` };
    }
    trailing.unshift(path.basename(probe));
    probe = parent;
  }
}

/**
 * Extracts every identifiable file/path target and `cwd`/`scope` directory from a pending request.
 * Checks `path`, `file_path`, `filePath`, `file`, `notebook_path`, `target`, `cwd`, `command` path args,
 * `parts` (`file`, `command`, `about`), `args`/`input`/`params`/`payload`/`permissions`, `summary`, and `detail`.
 */
export function extractRequestPathTargets(req) {
  const targets = [];
  const cwds = [];
  if (!req || typeof req !== 'object') return { targets, cwds };

  const seenObjects = new WeakSet();
  const pushTarget = (source, raw) => {
    const norm = normalizeCandidatePathString(raw);
    if (norm) targets.push({ source, raw: norm });
  };
  const pushCwd = (source, raw) => {
    const norm = normalizeCandidatePathString(raw);
    if (norm) cwds.push({ source, raw: norm });
  };

  const visitObject = (obj, prefix, depth) => {
    if (!obj || typeof obj !== 'object' || depth > 6 || seenObjects.has(obj)) return;
    seenObjects.add(obj);

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i += 1) {
        const item = obj[i];
        if (item && typeof item === 'object') {
          visitObject(item, `${prefix}[${i}]`, depth + 1);
        }
      }
      return;
    }

    for (const [key, val] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (SINGLE_PATH_KEYS.has(key)) {
        if (typeof val === 'string') {
          pushTarget(fullKey, val);
        } else if (val && typeof val === 'object') {
          visitObject(val, fullKey, depth + 1);
        }
        continue;
      }
      if (ARRAY_PATH_KEYS.has(key) && Array.isArray(val)) {
        for (let i = 0; i < val.length; i += 1) {
          const entry = val[i];
          if (typeof entry === 'string') pushTarget(`${fullKey}[${i}]`, entry);
          else if (entry && typeof entry === 'object') visitObject(entry, `${fullKey}[${i}]`, depth + 1);
        }
        continue;
      }
      if (CWD_KEYS.has(key) && typeof val === 'string') {
        pushCwd(fullKey, val);
        continue;
      }
      if (COMMAND_KEYS.has(key)) {
        extractPathsFromCommand(val, fullKey, targets);
        continue;
      }
      if (key === 'changes' && val && typeof val === 'object' && !Array.isArray(val)) {
        // Codex fileChange shape: `{ changes: { "<filePath>": { ... } } }`.
        for (const changePath of Object.keys(val)) {
          pushTarget(`${fullKey}<key>`, changePath);
        }
        continue;
      }
      if (key === 'edits' && Array.isArray(val)) {
        for (let i = 0; i < val.length; i += 1) {
          if (val[i] && typeof val[i] === 'object') {
            visitObject(val[i], `${fullKey}[${i}]`, depth + 1);
          }
        }
        continue;
      }
      if (key === 'parts' && val && typeof val === 'object' && !Array.isArray(val)) {
        if (typeof val.file === 'string') pushTarget(`${fullKey}.file`, val.file);
        if (val.command !== undefined) extractPathsFromCommand(val.command, `${fullKey}.command`, targets);
        if (typeof val.about === 'string') extractEmbeddedPathsFromText(val.about, `${fullKey}.about`, targets);
        continue;
      }
      if (key === 'input' && typeof val === 'string') {
        const trimmed = val.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
          try {
            const parsed = JSON.parse(trimmed);
            visitObject(parsed, fullKey, depth + 1);
            continue;
          } catch {
            // Fall through to embedded text scan.
          }
        }
        extractEmbeddedPathsFromText(trimmed, fullKey, targets);
        if (targets.length === 0 && looksLikePathToken(trimmed)) {
          pushTarget(fullKey, trimmed);
        }
        continue;
      }
      if (NESTED_CONTAINER_KEYS.has(key) && val && typeof val === 'object') {
        visitObject(val, fullKey, depth + 1);
      }
    }
  };

  visitObject(req, '', 0);

  // `scope` on PendingRequest holds `ctx.cwd` in ClaudeV3Driver, or a non-path label on other cards.
  if (typeof req.scope === 'string' && looksLikePathToken(req.scope.trim())) {
    pushCwd('scope', req.scope);
  }
  if (typeof req.summary === 'string') {
    extractEmbeddedPathsFromText(req.summary, 'summary', targets);
  }
  if (typeof req.detail === 'string') {
    extractEmbeddedPathsFromText(req.detail, 'detail', targets);
  }
  if (typeof req.title === 'string') {
    extractEmbeddedPathsFromText(req.title, 'title', targets);
  }

  // Deduplicate identical raw targets/cwds while preserving first-seen order.
  const dedupe = (items) => {
    const seen = new Set();
    return items.filter((item) => {
      const k = `${item.raw}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  return { targets: dedupe(targets), cwds: dedupe(cwds) };
}

/**
 * Extracts a tool/action name from explicit request fields or canonical driver titles/details.
 */
export function extractRequestToolName(req) {
  if (!req || typeof req !== 'object') return null;
  const direct = [
    req.tool,
    req.toolName,
    req.tool_name,
    req.action,
    req.name,
    req.args?.tool,
    req.args?.toolName,
    req.input && typeof req.input === 'object' ? req.input.tool ?? req.input.toolName : null,
    req.params?.tool,
  ];
  for (const val of direct) {
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  if (typeof req.title === 'string') {
    const title = req.title.trim();
    const allowMatch = /^Allow\s+([A-Za-z0-9_.:/-]+)\??$/i.exec(title);
    if (allowMatch) return allowMatch[1];
    const runMatch = /^Run this\s+([A-Za-z0-9_.:/-]+)\s+command\??$/i.exec(title);
    if (runMatch) return runMatch[1];
  }
  if (typeof req.detail === 'string') {
    const detailMatch = /^([A-Za-z0-9_.:/-]+)\s+requested approval\.?$/i.exec(req.detail.trim());
    if (detailMatch) return detailMatch[1];
  }
  return null;
}

function matchesAllowedToolName(extractedTool, allowedTools, { matchNamespacedSuffix = false } = {}) {
  if (!extractedTool || !Array.isArray(allowedTools) || allowedTools.length === 0) return false;
  const norm = extractedTool.trim().toLowerCase();
  for (const entry of allowedTools) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    const target = entry.trim().toLowerCase();
    if (norm === target) return true;
    if (matchNamespacedSuffix) {
      if (
        norm.endsWith(`__${target}`)
        || norm.endsWith(`/${target}`)
        || norm.endsWith(`:${target}`)
        || norm.endsWith(`.${target}`)
        || norm === `aos_${target}`
        || norm === `lattice_${target}`
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Picks a safe refusal decision strictly from `'deny'` or `'cancel'` — NEVER any `'allow*'` / `'accept*'`
 * and NEVER `req.decisions[0]`.
 */
export function selectRefusalDecision(decisions) {
  const list = Array.isArray(decisions) ? decisions : [];
  if (list.includes('deny')) return 'deny';
  if (list.includes('cancel')) return 'cancel';
  return 'cancel';
}

/**
 * Strict fail-closed evaluator for live-check pending control requests (R1).
 *
 * Approves/answers ONLY when ALL policy constraints pass:
 *   1. `req.kind` matches `policy.allowedKinds`.
 *   2. `policy.expectedDecision` is explicitly present in `req.decisions` (NEVER falls back to `req.decisions[0]`).
 *   3. When `policy.allowedTools` is specified, extracted tool/action name matches.
 *   4. Every extracted `cwd` / `scope` path resolves canonically (via nearest existing ancestor) inside `policy.allowedRoots`.
 *   5. Every extracted file/path target resolves canonically strictly inside `policy.allowedRoots` (and `os.tmpdir()`)
 *      and, when `policy.allowedTargets` is given, matches one of those exact canonical paths.
 *   6. When `policy.requireTargetInAllowedRoots` is true (default for `kind === 'approval'`), at least one
 *      identifiable in-bounds target MUST be present (`cwd` alone does not count).
 *   7. For `kind === 'input'` with `expectedDecision === 'answer'`, verifies non-empty `questions` (and optional
 *      `expectedQuestionSubstring`) and builds an explicit answer via `answerBuilder`.
 *
 * Any mismatch returns `{ accepted: false, decision: 'deny' | 'cancel', code, reason, ... }` — NEVER any `allow*`/`accept*`!
 */
export function decideExpectedPendingRequest(req, policy = {}) {
  const decisions = Array.isArray(req?.decisions) ? req.decisions : [];
  const refuse = (code, reason, extra = {}) => ({
    accepted: false,
    decision: selectRefusalDecision(decisions),
    code,
    reason,
    tool: extra.tool ?? extractRequestToolName(req),
    targets: extra.targets ?? [],
    cwds: extra.cwds ?? [],
  });

  if (!req || typeof req !== 'object' || typeof req.kind !== 'string' || !req.kind.trim()) {
    return refuse('INVALID_REQUEST', 'Pending request is missing a valid string kind.');
  }

  const allowedKinds = Array.isArray(policy.allowedKinds) ? policy.allowedKinds : [];
  if (!allowedKinds.includes(req.kind)) {
    return refuse(
      'UNEXPECTED_REQUEST_KIND',
      `Unexpected pending request kind '${req.kind}' (allowed: [${allowedKinds.join(', ')}]).`,
    );
  }

  const expectedDecision = typeof policy.expectedDecision === 'string' && policy.expectedDecision.trim()
    ? policy.expectedDecision.trim()
    : null;
  if (!expectedDecision) {
    return refuse('NO_EXPECTED_DECISION', 'Policy allows no expected decision for this request (fail closed).');
  }
  if (!decisions.includes(expectedDecision)) {
    return refuse(
      'MISSING_EXPECTED_DECISION',
      `Expected decision '${expectedDecision}' is not offered in req.decisions ([${decisions.join(', ')}]); refusing without fallback.`,
    );
  }

  const extractedTool = extractRequestToolName(req);
  if (Array.isArray(policy.allowedTools)) {
    const matched = matchesAllowedToolName(extractedTool, policy.allowedTools, {
      matchNamespacedSuffix: Boolean(policy.matchNamespacedToolSuffix),
    });
    if (!matched) {
      return refuse(
        'UNEXPECTED_REQUEST_TOOL',
        `Unexpected or missing tool '${String(extractedTool ?? '')}' (allowed: [${policy.allowedTools.join(', ')}]).`,
        { tool: extractedTool },
      );
    }
  }

  const tmpDir = policy.tmpDir ?? os.tmpdir();
  const enforceTmpRoots = policy.enforceTmpRoots !== false;
  const rawRoots = Array.isArray(policy.allowedRoots) ? policy.allowedRoots : [];
  const canonicalRoots = [];
  for (const rawRoot of rawRoots) {
    if (enforceTmpRoots) {
      try {
        canonicalRoots.push(assertStrictTmpPath(rawRoot, { label: 'allowedRoot', tmpDir }));
      } catch (err) {
        return refuse(
          'INVALID_ALLOWED_ROOT',
          `Allowed root '${String(rawRoot)}' failed strict temp bound: ${err instanceof Error ? err.message : String(err)}`,
          { tool: extractedTool },
        );
      }
    } else {
      const res = resolveCanonicalPathWithNearestAncestor(rawRoot);
      if (!res.ok) {
        return refuse('INVALID_ALLOWED_ROOT', `Allowed root '${String(rawRoot)}' invalid: ${res.reason}`, { tool: extractedTool });
      }
      canonicalRoots.push(res.canonicalPath);
    }
  }

  const baseDir = typeof policy.baseDir === 'string' && policy.baseDir.trim()
    ? policy.baseDir
    : (canonicalRoots.length === 1 ? canonicalRoots[0] : undefined);

  const { targets, cwds } = extractRequestPathTargets(req);
  const rawTargetList = targets.map((t) => t.raw);
  const rawCwdList = cwds.map((c) => c.raw);

  const verifiedCwds = [];
  for (const cwdEntry of cwds) {
    if (canonicalRoots.length === 0) {
      return refuse(
        'CWD_OUTSIDE_ALLOWED_ROOTS',
        `Request specifies cwd '${cwdEntry.raw}' (${cwdEntry.source}) with no allowedRoots configured.`,
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    const resolved = resolveCanonicalPathWithNearestAncestor(cwdEntry.raw, { baseDir });
    if (!resolved.ok) {
      return refuse(
        'CWD_OUTSIDE_ALLOWED_ROOTS',
        `Request cwd '${cwdEntry.raw}' (${cwdEntry.source}) refused: ${resolved.reason}`,
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    if (enforceTmpRoots) {
      try {
        assertStrictTmpPath(resolved.canonicalPath, { label: cwdEntry.source, tmpDir });
      } catch (err) {
        return refuse(
          'CWD_OUTSIDE_ALLOWED_ROOTS',
          `Request cwd '${resolved.canonicalPath}' (${cwdEntry.source}) is outside temp sandbox: ${err instanceof Error ? err.message : String(err)}`,
          { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
        );
      }
    }
    const inside = canonicalRoots.some((root) => isSameOrInside(resolved.canonicalPath, root));
    if (!inside) {
      return refuse(
        'CWD_OUTSIDE_ALLOWED_ROOTS',
        `Request cwd '${resolved.canonicalPath}' (${cwdEntry.source}) lies outside allowed roots.`,
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    verifiedCwds.push(resolved.canonicalPath);
  }

  const allowRootSelf = Boolean(policy.allowRootSelf);
  const canonicalAllowedTargets = [];
  if (Array.isArray(policy.allowedTargets) && policy.allowedTargets.length > 0) {
    for (const rawAllowedTarget of policy.allowedTargets) {
      const res = resolveCanonicalPathWithNearestAncestor(rawAllowedTarget, { baseDir });
      if (!res.ok) {
        return refuse(
          'INVALID_ALLOWED_TARGET',
          `Allowed target '${String(rawAllowedTarget)}' invalid: ${res.reason}`,
          { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
        );
      }
      canonicalAllowedTargets.push(normalizeForCompare(res.canonicalPath));
    }
  }

  const verifiedTargets = [];
  for (const targetEntry of targets) {
    if (canonicalRoots.length === 0) {
      return refuse(
        'TARGET_OUTSIDE_ALLOWED_ROOTS',
        `Request target '${targetEntry.raw}' (${targetEntry.source}) refused because no allowedRoots are configured.`,
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    const resolved = resolveCanonicalPathWithNearestAncestor(targetEntry.raw, { baseDir });
    if (!resolved.ok) {
      return refuse(
        'TARGET_OUTSIDE_ALLOWED_ROOTS',
        `Request target '${targetEntry.raw}' (${targetEntry.source}) refused: ${resolved.reason}`,
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    if (enforceTmpRoots) {
      try {
        assertStrictTmpPath(resolved.canonicalPath, { label: targetEntry.source, tmpDir });
      } catch (err) {
        return refuse(
          'TARGET_OUTSIDE_ALLOWED_ROOTS',
          `Request target '${resolved.canonicalPath}' (${targetEntry.source}) is outside temp sandbox: ${err instanceof Error ? err.message : String(err)}`,
          { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
        );
      }
    }
    const inside = canonicalRoots.some((root) => (
      allowRootSelf ? isSameOrInside(resolved.canonicalPath, root) : isStrictChild(resolved.canonicalPath, root)
    ));
    if (!inside) {
      return refuse(
        'TARGET_OUTSIDE_ALLOWED_ROOTS',
        `Request target '${resolved.canonicalPath}' (${targetEntry.source}) lies outside allowed temp dir(s).`,
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    if (canonicalAllowedTargets.length > 0 && !canonicalAllowedTargets.includes(normalizeForCompare(resolved.canonicalPath))) {
      return refuse(
        'TARGET_NOT_IN_ALLOWED_TARGETS',
        `Request target '${resolved.canonicalPath}' (${targetEntry.source}) does not match expected file target(s).`,
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    verifiedTargets.push(resolved.canonicalPath);
  }

  const requireTarget = policy.requireTargetInAllowedRoots ?? (req.kind === 'approval');
  if (requireTarget && verifiedTargets.length === 0) {
    return refuse(
      'MISSING_APPROVAL_TARGET',
      'Approval request has no identifiable in-bounds file/path target (cwd/scope alone is insufficient); refusing.',
      { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
    );
  }

  let answers;
  if (req.kind === 'input' && expectedDecision === 'answer') {
    const questions = Array.isArray(req.questions) ? req.questions : [];
    if (questions.length === 0) {
      return refuse(
        'MISSING_INPUT_QUESTIONS',
        'Input request carries no questions to answer.',
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    if (typeof policy.expectedQuestionSubstring === 'string' && policy.expectedQuestionSubstring.trim()) {
      const needle = policy.expectedQuestionSubstring.trim().toLowerCase();
      const matchedQuestion = questions.some((q) => {
        const text = typeof q?.question === 'string' ? q.question : (typeof q?.prompt === 'string' ? q.prompt : '');
        return text.toLowerCase().includes(needle);
      });
      if (!matchedQuestion) {
        return refuse(
          'UNEXPECTED_INPUT_QUESTION',
          `Input request question did not match expected substring '${policy.expectedQuestionSubstring}'.`,
          { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
        );
      }
    }
    if (typeof policy.answerBuilder !== 'function') {
      return refuse(
        'MISSING_ANSWER_BUILDER',
        'Policy requires an explicit answerBuilder to answer input requests.',
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    const built = policy.answerBuilder(req);
    if (!built || typeof built !== 'object' || Array.isArray(built) || Object.keys(built).length === 0) {
      return refuse(
        'REJECTED_BY_ANSWER_BUILDER',
        'Explicit answerBuilder declined to answer this input request.',
        { tool: extractedTool, targets: rawTargetList, cwds: rawCwdList },
      );
    }
    answers = built;
  }

  return {
    accepted: true,
    decision: expectedDecision,
    ...(answers ? { answers } : {}),
    code: 'MATCHED_EXPECTED_REQUEST',
    reason: `Matched expected ${req.kind} request (${expectedDecision}).`,
    tool: extractedTool,
    verifiedTargets,
    verifiedCwds,
  };
}

/**
 * Builds an `onPendingRequest(req, managed)` callback enforcing `decideExpectedPendingRequest`.
 * Enriches `req` read-only with driver control `args` from `facade.core.cards.getControl(req.id)` when present.
 * Every unexpected request is answered with `'deny'` (or `'cancel'`, never `allow*`/`accept*`), appended to
 * `unexpectedRequests`, and causes callers to fail the check.
 */
export function createStrictPendingRequestHandler({
  policy,
  facade,
  unexpectedRequests,
  acceptedRequests = [],
  label = 'turn',
  onAccepted,
  onRejected,
}) {
  return async (req, managed) => {
    let controlReq = null;
    try {
      controlReq = facade?.core?.cards?.getControl?.(req.id)?.request ?? null;
    } catch {
      controlReq = null;
    }
    const enrichedReq = controlReq
      ? {
          ...req,
          ...(req.args === undefined && controlReq.args !== undefined ? { args: controlReq.args } : {}),
          ...(req.parts === undefined && controlReq.parts !== undefined ? { parts: controlReq.parts } : {}),
          ...(req.detail === undefined && controlReq.detail !== undefined ? { detail: controlReq.detail } : {}),
        }
      : req;

    const outcome = decideExpectedPendingRequest(enrichedReq, policy);
    const answerPayload = {
      decision: outcome.decision,
      ...(outcome.answers ? { answers: outcome.answers } : {}),
    };

    if (outcome.accepted) {
      await managed.answer(req.id, req.binding, answerPayload);
      const record = {
        label,
        id: req.id,
        kind: req.kind,
        title: req.title,
        tool: outcome.tool,
        decision: outcome.decision,
        verifiedTargets: outcome.verifiedTargets,
        ...(outcome.answers ? { answers: outcome.answers } : {}),
      };
      acceptedRequests.push(record);
      if (typeof onAccepted === 'function') await onAccepted(record, req, outcome);
      return outcome;
    }

    let refusalAnswerError = null;
    try {
      await managed.answer(req.id, req.binding, answerPayload);
    } catch (err) {
      refusalAnswerError = err instanceof Error ? err.message : String(err);
    }
    const violation = {
      label,
      id: req.id,
      kind: req.kind,
      title: req.title,
      tool: outcome.tool,
      decision: outcome.decision,
      code: outcome.code,
      reason: outcome.reason,
      targets: outcome.targets,
      cwds: outcome.cwds,
      ...(refusalAnswerError ? { refusalAnswerError } : {}),
    };
    unexpectedRequests.push(violation);
    if (typeof onRejected === 'function') await onRejected(violation, req, outcome);
    return outcome;
  };
}

export function formatUnexpectedRequestsError(unexpectedRequests, checkLabel = 'Live Check') {
  const summary = unexpectedRequests
    .map((u) => `[${u.label}] id=${u.id} kind=${String(u.kind)} tool=${String(u.tool ?? 'unknown')} code=${u.code} decision=${u.decision}: ${u.reason}`)
    .join('; ');
  return codedError(
    `[${checkLabel}] Refused ${unexpectedRequests.length} unexpected pending request(s): ${summary}`,
    'UNEXPECTED_PENDING_REQUEST',
    { unexpectedRequests },
  );
}

const CODEX_STATE_DB_RE = /^state_(\d{1,4})\.sqlite$/;
const SAFE_THREAD_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
let cachedSqliteModule;

function loadBuiltinSqliteReadOnly() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  const origEmit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const msg = typeof warning === 'string' ? warning : warning?.message;
    if (typeof msg === 'string' && /sqlite/i.test(msg)) return;
    return origEmit.call(process, warning, ...rest);
  };
  try {
    cachedSqliteModule = typeof process.getBuiltinModule === 'function'
      ? (process.getBuiltinModule('node:sqlite') ?? null)
      : null;
  } catch {
    cachedSqliteModule = null;
  } finally {
    process.emitWarning = origEmit;
  }
  return cachedSqliteModule;
}

function normalizePathForIndexMatch(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const cleaned = stripExtendedPrefix(rawPath.trim());
  try {
    return normalizeForCompare(realpathClean(cleaned));
  } catch {
    return normalizeForCompare(path.resolve(cleaned));
  }
}

/**
 * Strictly READ-ONLY check against Codex's own thread index (`<codexHome>/state_<n>.sqlite`) counting threads
 * whose `cwd` (or `project`) column matches `projectDir` (R4, Rule 3).
 *
 * Safety guarantees:
 *   - NEVER opens `auth.json` or any credential file.
 *   - Opens SQLite strictly with `{ readOnly: true }` and closes immediately after reading.
 *   - Selects id, project path and, where supported, the attachment link and source tag. Never `first_user_message`, `preview`,
 *     `creator_account_id`, `sandbox_policy`, `git_origin_url`, or any secret column.
 *   - Refuses symlinks/junctions and any `state_<n>.sqlite` whose real path escapes `codexHome`.
 */
export function inspectCodexIndexThreadsForProject(projectDir, codexHome, { expectedThreadId } = {}) {
  const normProject = normalizePathForIndexMatch(projectDir);
  if (!normProject) {
    return { available: false, reason: 'Invalid or empty projectDir.' };
  }

  const resolvedHome = typeof codexHome === 'string' && codexHome.trim()
    ? codexHome.trim()
    : (codexHome === null ? '' : (process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')));
  if (!resolvedHome) {
    return { available: false, reason: 'No CODEX_HOME supplied.' };
  }

  let canonicalHome;
  let entries;
  try {
    const homeStat = tryLstat(resolvedHome);
    if (!homeStat) {
      return { available: false, reason: 'Codex home directory does not exist.' };
    }
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
      return { available: false, reason: 'Codex home path is not a plain directory.' };
    }
    canonicalHome = realpathClean(resolvedHome);
    entries = fs.readdirSync(canonicalHome, { withFileTypes: true });
  } catch (err) {
    return { available: false, reason: `Unable to read Codex home directory: ${err instanceof Error ? err.message : String(err)}` };
  }

  const candidates = entries
    .filter((e) => CODEX_STATE_DB_RE.test(e.name))
    .sort((a, b) => Number(CODEX_STATE_DB_RE.exec(b.name)[1]) - Number(CODEX_STATE_DB_RE.exec(a.name)[1]));

  if (candidates.length === 0) {
    return { available: false, reason: 'No state_<n>.sqlite thread index found in CODEX_HOME.' };
  }

  let dbFile = null;
  let dbName = null;
  for (const candidate of candidates) {
    const candidatePath = path.join(canonicalHome, candidate.name);
    try {
      const st = fs.lstatSync(candidatePath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const real = realpathClean(candidatePath);
      if (!isSameOrInside(real, canonicalHome)) continue;
      dbFile = real;
      dbName = candidate.name;
      break;
    } catch {
      continue;
    }
  }
  if (!dbFile) {
    return { available: false, reason: 'Refused symlinked or out-of-bounds state_<n>.sqlite file(s).' };
  }

  const sqlite = loadBuiltinSqliteReadOnly();
  if (!sqlite || typeof sqlite.DatabaseSync !== 'function') {
    return { available: false, reason: 'Node built-in node:sqlite module is unavailable.' };
  }

  let conn;
  try {
    conn = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    const cols = conn.prepare('PRAGMA table_info(threads)').all();
    const colNames = new Set(cols.map((c) => (typeof c?.name === 'string' ? c.name.toLowerCase() : '')));
    if (!colNames.has('id')) {
      return { available: false, reason: `Index '${dbName}' does not contain a threads(id, ...) table.` };
    }
    const matchCols = ['cwd', 'project'].filter((c) => colNames.has(c));
    if (matchCols.length === 0) {
      return { available: false, reason: `Index '${dbName}' threads table has neither cwd nor project column.` };
    }
    const links = colNames.has('thread_source') && colNames.has('attached_thread_parent_id');
    const columns = links ? [...matchCols, 'thread_source', 'attached_thread_parent_id'] : matchCols;
    const rows = conn.prepare(`SELECT id, ${columns.join(', ')} FROM threads`).all();
    const matchedIds = new Set();
    for (const row of rows) {
      const rawId = typeof row?.id === 'string' ? row.id.trim() : '';
      if (!rawId || !SAFE_THREAD_ID_RE.test(rawId)) continue;
      let matched = false;
      for (const col of matchCols) {
        const val = row[col];
        if (typeof val === 'string' && normalizePathForIndexMatch(val) === normProject) {
          matched = true;
          break;
        }
      }
      if (matched) matchedIds.add(rawId);
    }
    const expectedNorm = typeof expectedThreadId === 'string' && expectedThreadId.trim()
      ? expectedThreadId.trim().toLowerCase()
      : null;
    // Only the expected conversation's own marked source may be discounted. A stray source, another
    // attachment, an unmarked parent or a thread in another project must never make a duplicate pass.
    const storedRows = matchedIds.size;
    if (links && expectedNorm) {
      const expected = rows.find(r => matchedIds.has(r.id) && r.id.toLowerCase() === expectedNorm && r.thread_source === 'lattice_aspect');
      const sourceId = expected?.attached_thread_parent_id;
      if (sourceId && matchedIds.has(sourceId) && rows.some(r => r.id === sourceId && r.thread_source === 'lattice_aspect_source' && !r.attached_thread_parent_id)) {
        matchedIds.delete(sourceId);
      }
    }
    const threadIds = Array.from(matchedIds).sort();
    const threadCount = threadIds.length;
    return {
      available: true,
      indexFile: dbName,
      ...(links ? { storedRows, attachedSources: storedRows - threadCount } : {}),
      threadCount,
      threadIds,
      exactlyOne: threadCount === 1,
      ...(expectedNorm ? { includesExpectedThread: threadIds.some((id) => id.toLowerCase() === expectedNorm) } : {}),
    };
  } catch (err) {
    return { available: false, reason: `Failed to read Codex index '${dbName}' read-only: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    try {
      conn?.close();
    } catch {
      // already closed
    }
  }
}

export function readRunMarker(dirPath) {
  const markerPath = path.join(dirPath, MARKER_FILENAME);
  const st = tryLstat(markerPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.runId !== 'string' || parsed.runId.length === 0) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function inspectExistingUnmarkedPath(targetPath, { runId, label = '--workdir', tmpDir = os.tmpdir() } = {}) {
  const canonicalTarget = assertStrictTmpPath(targetPath, { label, tmpDir });
  const st = tryLstat(canonicalTarget);
  if (!st) return { canonicalPath: canonicalTarget, exists: false, hasMatchingMarker: false };
  const marker = st.isDirectory() && !st.isSymbolicLink() ? readRunMarker(canonicalTarget) : null;
  return {
    canonicalPath: canonicalTarget,
    exists: true,
    hasMatchingMarker: Boolean(runId && marker && marker.runId === runId),
  };
}

/**
 * Creates a directory strictly inside `os.tmpdir()`, writes `.lattice-live-check-marker.json` with `{ runId, ... }`,
 * and records its canonical path in `createdDirs`.
 *
 * Refuses IMMEDIATELY before creating, modifying, or deleting anything if `targetPath` already exists without a
 * matching marker for this run (`allowExistingMatchingRun` permits reopening within the SAME run, e.g. Boot 2).
 */
export function createMarkedTempDir(targetPath, {
  runId,
  script = 'live-check',
  role = 'workdir',
  createdDirs,
  allowExistingMatchingRun = false,
  label = '--workdir',
  tmpDir = os.tmpdir(),
}) {
  if (typeof runId !== 'string' || runId.trim() === '') {
    throw codedError('createMarkedTempDir requires a non-empty runId.', 'INVALID_RUN_ID');
  }
  const canonicalTmp = realpathClean(path.resolve(tmpDir));
  const canonicalTarget = assertStrictTmpPath(targetPath, { label, tmpDir });
  const normKey = normalizeForCompare(canonicalTarget);

  const existing = tryLstat(canonicalTarget);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw codedError(
        `Refused unsafe ${label} '${canonicalTarget}': path already exists and is not a real directory.`,
        'UNSAFE_EXISTING_PATH',
      );
    }
    const marker = readRunMarker(canonicalTarget);
    if (allowExistingMatchingRun && marker && marker.runId === runId && createdDirs?.has(normKey)) {
      return canonicalTarget;
    }
    const detail = marker
      ? `contains marker for a different runId ('${marker.runId}', expected '${runId}')`
      : `missing '${MARKER_FILENAME}' run marker`;
    throw codedError(
      `Refused existing ${label} '${canonicalTarget}': ${detail}. Pass a fresh non-existent path inside os.tmpdir() or omit the flag to auto-generate one.`,
      'UNMARKED_EXISTING_DIR',
    );
  }

  fs.mkdirSync(canonicalTarget, { recursive: true });

  // Re-verify canonical location post-mkdir to guard against symlink race conditions.
  const actualCanonical = realpathClean(canonicalTarget);
  if (!isStrictChild(actualCanonical, canonicalTmp)) {
    throw codedError(
      `Refused unsafe ${label} '${actualCanonical}': resolved outside os.tmpdir() after creation.`,
      'PATH_OUTSIDE_TMPDIR',
    );
  }

  const marker = {
    version: 1,
    runId,
    createdAt: new Date().toISOString(),
    pid: process.pid,
    script,
    role,
  };
  const markerPath = path.join(actualCanonical, MARKER_FILENAME);
  fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });

  const actualNorm = normalizeForCompare(actualCanonical);
  if (createdDirs instanceof Set) {
    createdDirs.add(actualNorm);
  }
  return actualCanonical;
}

/**
 * Deletes a directory ONLY when ALL three invariants hold:
 *   (a) canonical path is strictly inside `os.tmpdir()` (and not a symlink/junction),
 *   (b) normalized canonical path is in this run's `createdDirs` Set, AND
 *   (c) `.lattice-live-check-marker.json` exists inside it as a regular file with `marker.runId === runId`.
 */
export function safeRemoveCreatedDir(dirPath, { runId, createdDirs, tmpDir = os.tmpdir() }) {
  if (typeof runId !== 'string' || runId.trim() === '') {
    throw codedError('Refused delete: runId must be a non-empty string.', 'INVALID_RUN_ID');
  }
  if (!(createdDirs instanceof Set)) {
    throw codedError('Refused delete: createdDirs Set is required.', 'DIR_NOT_OWNED_BY_RUN');
  }
  const resolved = path.resolve(dirPath);
  const st = tryLstat(resolved);
  if (!st) {
    return { removed: false, existed: false, path: resolved };
  }
  if (st.isSymbolicLink()) {
    throw codedError(
      `Refused to delete '${resolved}': target is a symbolic link or junction.`,
      'SYMLINK_DELETE_REFUSED',
    );
  }
  if (!st.isDirectory()) {
    throw codedError(`Refused to delete '${resolved}': target is not a directory.`, 'NOT_A_DIRECTORY');
  }

  // (a) Strictly inside canonical os.tmpdir()
  const canonicalDir = assertStrictTmpPath(resolved, { label: 'cleanup target', tmpDir });
  const normKey = normalizeForCompare(canonicalDir);

  // (b) Owned by this run's createdDirs set
  if (!createdDirs.has(normKey)) {
    throw codedError(
      `Refused to delete '${canonicalDir}': directory was not created by the current run.`,
      'DIR_NOT_OWNED_BY_RUN',
    );
  }

  // (c) Valid marker file with matching runId
  const marker = readRunMarker(canonicalDir);
  if (!marker || marker.runId !== runId) {
    const detail = marker ? `marker.runId='${marker.runId}' !== '${runId}'` : `missing '${MARKER_FILENAME}'`;
    throw codedError(
      `Refused to delete '${canonicalDir}': invalid or missing run marker (${detail}).`,
      'INVALID_OR_MISSING_MARKER',
    );
  }

  fs.rmSync(canonicalDir, { recursive: true, force: true });
  createdDirs.delete(normKey);
  return { removed: true, existed: true, path: canonicalDir };
}

export function createRunDirectoryManager({ runId, script, tmpDir = os.tmpdir() }) {
  const createdDirs = new Set();
  const canonicalByNorm = new Map();

  return {
    runId,
    script,
    tmpDir,
    createdDirs,
    createDir(targetPath, role, { allowExistingMatchingRun = false, label = `--${role}` } = {}) {
      const created = createMarkedTempDir(targetPath, {
        runId,
        script,
        role,
        createdDirs,
        allowExistingMatchingRun,
        label,
        tmpDir,
      });
      canonicalByNorm.set(normalizeForCompare(created), created);
      return created;
    },
    removeDir(targetPath) {
      const res = safeRemoveCreatedDir(targetPath, { runId, createdDirs, tmpDir });
      if (res.removed) {
        canonicalByNorm.delete(normalizeForCompare(res.path));
      }
      return res;
    },
    listCreatedDirs() {
      return Array.from(canonicalByNorm.values());
    },
    cleanup({ keepTemp = false } = {}) {
      const tracked = Array.from(canonicalByNorm.entries());
      if (keepTemp) {
        return {
          cleaned: false,
          keepTemp: true,
          reason: '--keep-temp passed',
          removedDirs: [],
          preservedDirs: tracked.map(([, p]) => p),
          refusedDirs: [],
        };
      }
      // Remove deepest child directories first so parent markers remain intact until their turn.
      tracked.sort((a, b) => b[1].length - a[1].length);
      const removedDirs = [];
      const refusedDirs = [];
      for (const [normKey, dirPath] of tracked) {
        try {
          const res = safeRemoveCreatedDir(dirPath, { runId, createdDirs, tmpDir });
          canonicalByNorm.delete(normKey);
          if (res.removed) removedDirs.push(res.path);
        } catch (err) {
          refusedDirs.push({
            path: dirPath,
            code: err && typeof err === 'object' && 'code' in err ? String(err.code) : 'CLEANUP_ERROR',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return {
        cleaned: refusedDirs.length === 0,
        keepTemp: false,
        removedDirs,
        preservedDirs: [],
        refusedDirs,
      };
    },
  };
}

/**
 * Kills a single tracked child process tree by PID (NEVER by image name — Rule 5).
 */
export function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return { pid, attempted: false, ok: false, reason: 'invalid-or-self-pid' };
  }
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3_000,
      });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
    return { pid, attempted: true, ok: true };
  } catch {
    // Already exited (ESRCH / taskkill exit 128) is treated as harmless during hard teardown.
    return { pid, attempted: true, ok: false, reason: 'already-exited-or-inaccessible' };
  }
}

/**
 * Tracks spawned child processes and enforces a hard cap (`PROCESS_CAP_EXCEEDED`).
 */
export function createProcessTracker({
  maxProcesses = DEFAULT_MAX_PROCESSES,
  hardCeiling = HARD_MAX_PROCESSES,
  killPidTreeFn = killPidTree,
} = {}) {
  if (!Number.isInteger(hardCeiling) || hardCeiling < 1) {
    throw codedError(`Invalid hardCeiling '${hardCeiling}'.`, 'INVALID_MAX_PROCESSES');
  }
  if (!Number.isInteger(maxProcesses) || maxProcesses < 1 || maxProcesses > hardCeiling) {
    throw codedError(
      `Invalid maxProcesses '${maxProcesses}': must be an integer between 1 and ${hardCeiling}.`,
      'INVALID_MAX_PROCESSES',
    );
  }

  let startedCount = 0;
  let bypassDepth = 0;
  const trackedPids = new Set();
  const history = [];

  const assertUnderCap = (command) => {
    if (startedCount >= maxProcesses) {
      throw codedError(
        `PROCESS_CAP_EXCEEDED: attempted to start process #${startedCount + 1} ('${command}'), exceeding cap of ${maxProcesses}.`,
        'PROCESS_CAP_EXCEEDED',
        { processesStarted: startedCount, maxProcesses, command },
      );
    }
  };

  const registerSpawnedPid = (pid, { command = 'unknown', alreadyCounted = false } = {}) => {
    if (!alreadyCounted) {
      if (startedCount >= maxProcesses) {
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
          killPidTreeFn(pid);
        }
        assertUnderCap(command);
      }
      startedCount += 1;
    }
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      trackedPids.add(pid);
    }
    history.push({ pid: Number.isInteger(pid) ? pid : null, command: String(command), at: new Date().toISOString() });
    return { processesStarted: startedCount, maxProcesses };
  };

  const unregisterPid = (pid) => {
    if (Number.isInteger(pid)) trackedPids.delete(pid);
  };

  const killAllTracked = () => {
    bypassDepth += 1;
    const results = [];
    try {
      for (const pid of Array.from(trackedPids)) {
        results.push(killPidTreeFn(pid));
        trackedPids.delete(pid);
      }
    } finally {
      bypassDepth -= 1;
    }
    return results;
  };

  const installSpawnHook = () => {
    const origSpawn = ChildProcess.prototype.spawn;
    let restored = false;
    ChildProcess.prototype.spawn = function hookedSpawn(options) {
      if (bypassDepth > 0) {
        return origSpawn.call(this, options);
      }
      const command = options && typeof options === 'object' && typeof options.file === 'string'
        ? options.file
        : 'child_process';
      assertUnderCap(command);
      startedCount += 1;
      const result = origSpawn.call(this, options);
      const pid = this.pid;
      registerSpawnedPid(pid, { command, alreadyCounted: true });
      if (Number.isInteger(pid) && pid > 0) {
        const drop = () => unregisterPid(pid);
        this.once('exit', drop);
        this.once('close', drop);
        this.once('error', drop);
      }
      return result;
    };
    return {
      restore() {
        if (restored) return;
        restored = true;
        ChildProcess.prototype.spawn = origSpawn;
      },
    };
  };

  return {
    maxProcesses,
    hardCeiling,
    recordSpawnStart(command = 'child_process') {
      assertUnderCap(command);
      startedCount += 1;
      return { processesStarted: startedCount, maxProcesses };
    },
    registerSpawnedPid,
    unregisterPid,
    killAllTracked,
    installSpawnHook,
    withBypass(fn) {
      bypassDepth += 1;
      try {
        return fn();
      } finally {
        bypassDepth -= 1;
      }
    },
    getTrackedPids() {
      return Array.from(trackedPids).sort((a, b) => a - b);
    },
    getStats() {
      return {
        maxProcesses,
        hardCeiling,
        processesStarted: startedCount,
        activeTrackedPids: Array.from(trackedPids).sort((a, b) => a - b),
      };
    },
  };
}

/**
 * True hard-stop controller:
 * When `timeoutMs` fires (or `trigger()` is invoked on SIGINT/SIGTERM), emits a concise single-line JSON
 * notice, gives `close()` at most `graceMs` (default 1500ms), unconditionally kills every tracked spawned
 * child PID tree, runs synchronous marker-verified cleanup, and calls `exitFn(exitCode)` (default `124`)
 * WHETHER OR NOT `close()` ever settles.
 */
export function createHardStopController({
  timeoutMs,
  graceMs = DEFAULT_HARD_STOP_GRACE_MS,
  checkId = 'LIVE-CHECK',
  getCloseFn = () => undefined,
  getTrackedPids = () => [],
  killPidTreeFn = killPidTree,
  exitFn = (code) => process.exit(code),
  writeLineFn = (line) => console.error(line),
  onSyncCleanup,
}) {
  let triggered = false;
  let finalized = false;
  let forceTimer = null;

  const trigger = (reason = 'hard_timeout', exitCode = TIMEOUT_EXIT_CODE) => {
    if (triggered) return;
    triggered = true;
    clearTimeout(hardTimer);

    const pidsSnapshot = Array.from(new Set(getTrackedPids().filter((p) => Number.isInteger(p) && p > 0)));
    const notice = {
      event: reason,
      check: checkId,
      timeoutMs,
      graceMs,
      trackedPids: pidsSnapshot,
      exitCode,
      at: new Date().toISOString(),
    };
    try {
      writeLineFn(JSON.stringify(notice));
    } catch {
      // Never block forced exit on stderr write error.
    }

    const finalize = () => {
      if (finalized) return;
      finalized = true;
      if (forceTimer !== null) {
        clearTimeout(forceTimer);
        forceTimer = null;
      }
      const allPids = Array.from(new Set([
        ...pidsSnapshot,
        ...getTrackedPids().filter((p) => Number.isInteger(p) && p > 0),
      ]));
      for (const pid of allPids) {
        try {
          killPidTreeFn(pid);
        } catch {
          // Keep killing remaining tracked PIDs.
        }
      }
      if (typeof onSyncCleanup === 'function') {
        try {
          onSyncCleanup();
        } catch {
          // Best-effort cleanup only; never prevent forced exit.
        }
      }
      exitFn(exitCode);
    };

    const boundedGrace = Number.isFinite(graceMs) ? Math.max(0, Math.floor(graceMs)) : DEFAULT_HARD_STOP_GRACE_MS;
    forceTimer = setTimeout(finalize, boundedGrace);

    const closeFn = getCloseFn();
    if (typeof closeFn === 'function') {
      Promise.resolve()
        .then(() => closeFn())
        .then(finalize, finalize);
    } else {
      finalize();
    }
  };

  const hardTimer = setTimeout(() => {
    trigger('hard_timeout', TIMEOUT_EXIT_CODE);
  }, Math.max(0, Math.floor(timeoutMs)));

  return {
    trigger,
    disarm() {
      clearTimeout(hardTimer);
      if (forceTimer !== null) {
        clearTimeout(forceTimer);
        forceTimer = null;
      }
    },
    isTriggered: () => triggered,
    isFinalized: () => finalized,
  };
}

export function installSignalHandlers(hardStop) {
  const onSigInt = () => hardStop.trigger('SIGINT', 130);
  const onSigTerm = () => hardStop.trigger('SIGTERM', 143);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  return () => {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };
}

/**
 * Real `--max-turns` hard cap: throws `MAX_TURNS_EXCEEDED` BEFORE dispatching if `turnsUsed >= maxTurns`.
 */
export function createTurnBudget(maxTurns) {
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw codedError(`Invalid --max-turns '${maxTurns}': must be an integer >= 1.`, 'INVALID_MAX_TURNS');
  }
  let used = 0;

  const consume = (label = 'send') => {
    if (used >= maxTurns) {
      throw codedError(
        `MAX_TURNS_EXCEEDED: refused turn '${label}' because turnsUsed (${used}) reached --max-turns cap (${maxTurns}).`,
        'MAX_TURNS_EXCEEDED',
        { turnsUsed: used, maxTurns, label },
      );
    }
    used += 1;
    return { turnNumber: used, maxTurns, remaining: maxTurns - used };
  };

  const wrapManagedSend = (managed) => {
    if (!managed || typeof managed.send !== 'function') return managed;
    if (managed.send[BUDGET_WRAPPED]) return managed;
    const origSend = managed.send.bind(managed);
    const wrapped = function budgetedSend(sessionId, payload, ...rest) {
      const label = payload && typeof payload === 'object' && typeof payload.idempotencyKey === 'string'
        ? payload.idempotencyKey
        : 'send';
      consume(label);
      return origSend(sessionId, payload, ...rest);
    };
    wrapped[BUDGET_WRAPPED] = true;
    managed.send = wrapped;
    return managed;
  };

  return {
    maxTurns,
    consume,
    wrapManagedSend,
    getStats: () => ({ maxTurns, turnsUsed: used, remaining: Math.max(0, maxTurns - used) }),
  };
}

const SECRET_PATTERNS = [
  { id: 'private-key-pem', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { id: 'anthropic-api-key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { id: 'openai-project-key', re: /\bsk-proj-[A-Za-z0-9_-]{16,}\b/g },
  { id: 'generic-sk-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'github-classic-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { id: 'github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { id: 'aws-access-key-id', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'huggingface-token', re: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { id: 'jwt-token', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g },
  { id: 'sensitive-json-field', re: /"(?:access_token|refresh_token|id_token|client_secret|api_key|apiKey|pageKey|password)"\s*:\s*"[^"\s]{6,}"/g },
];

/**
 * Scans serialized report text for common secret patterns (never returns the matched secret value).
 */
export function findSecretPatterns(input, { forbiddenLiterals = [] } = {}) {
  const text = typeof input === 'string' ? input : JSON.stringify(input, null, 2);
  const hits = [];
  for (const { id, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      hits.push({ id, offset: match.index ?? 0 });
    }
  }
  for (const literal of forbiddenLiterals) {
    if (typeof literal !== 'string' || literal.length < 8) continue;
    const idx = text.indexOf(literal);
    if (idx >= 0) {
      hits.push({ id: 'forbidden-run-secret', offset: idx });
    }
  }
  return hits;
}

export function assertNoSecretsInReport(report, { forbiddenLiterals = [] } = {}) {
  const serialized = typeof report === 'string' ? report : JSON.stringify(report, null, 2);
  const hits = findSecretPatterns(serialized, { forbiddenLiterals });
  if (hits.length > 0) {
    const ids = Array.from(new Set(hits.map((h) => h.id))).join(', ');
    throw codedError(
      `SECRET_DETECTED_IN_REPORT: blocked report output matching pattern(s): ${ids}.`,
      'SECRET_DETECTED_IN_REPORT',
      { patternIds: Array.from(new Set(hits.map((h) => h.id))), hitCount: hits.length },
    );
  }
  return { ok: true, patternsChecked: SECRET_PATTERNS.length, serialized };
}

export function parseLiveCheckArgs(argv, defaults = {}) {
  const flags = new Set();
  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 0) {
      values[arg.slice(0, eq)] = arg.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      values[arg] = argv[++i];
    } else {
      flags.add(arg);
    }
  }

  const maxTurnsCap = defaults.maxTurnsCap ?? 10;
  const maxTurnsDefault = defaults.maxTurns ?? 4;
  let maxTurns = maxTurnsDefault;
  if (values['--max-turns'] !== undefined) {
    const parsed = Number(values['--max-turns']);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxTurnsCap) {
      throw codedError(
        `Invalid --max-turns '${values['--max-turns']}': must be an integer between 1 and ${maxTurnsCap}.`,
        'INVALID_MAX_TURNS',
      );
    }
    maxTurns = parsed;
  }

  const maxProcessesDefault = defaults.maxProcesses ?? DEFAULT_MAX_PROCESSES;
  let maxProcesses = maxProcessesDefault;
  if (values['--max-processes'] !== undefined) {
    const parsed = Number(values['--max-processes']);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > HARD_MAX_PROCESSES) {
      throw codedError(
        `Invalid --max-processes '${values['--max-processes']}': must be an integer between 1 and ${HARD_MAX_PROCESSES}.`,
        'INVALID_MAX_PROCESSES',
      );
    }
    maxProcesses = parsed;
  }

  const perTurnRaw = Number(values['--per-turn-timeout-ms'] ?? defaults.perTurnTimeoutMs ?? 45_000);
  const perTurnTimeoutMs = Number.isFinite(perTurnRaw)
    ? Math.max(5_000, Math.min(180_000, Math.floor(perTurnRaw)))
    : (defaults.perTurnTimeoutMs ?? 45_000);

  let hardTimeoutRaw;
  if (values['--timeout-ms'] !== undefined) {
    hardTimeoutRaw = Number(values['--timeout-ms']);
  } else if (values['--hard-timeout-ms'] !== undefined) {
    hardTimeoutRaw = Number(values['--hard-timeout-ms']);
  } else if (values['--hard-timeout-s'] !== undefined) {
    hardTimeoutRaw = Number(values['--hard-timeout-s']) * 1000;
  } else {
    hardTimeoutRaw = defaults.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS;
  }
  const hardTimeoutMs = Number.isFinite(hardTimeoutRaw)
    ? Math.max(MIN_HARD_TIMEOUT_MS, Math.min(MAX_HARD_TIMEOUT_MS, Math.floor(hardTimeoutRaw)))
    : (defaults.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS);

  const checkSlug = defaults.checkSlug ?? 'check';
  const workdirExplicit = values['--workdir'] !== undefined;
  const projectExplicit = values['--project'] !== undefined;
  const scratchVaultExplicit = values['--scratch-vault'] !== undefined;
  const workdir = workdirExplicit ? path.resolve(values['--workdir']) : generateFreshRunDir(checkSlug);
  const projectDir = projectExplicit ? path.resolve(values['--project']) : undefined;
  const scratchVault = scratchVaultExplicit ? path.resolve(values['--scratch-vault']) : undefined;

  return {
    dryRun: flags.has('--dry-run'),
    verifyImports: flags.has('--verify-imports'),
    checkWiring: flags.has('--check-wiring') || (flags.has('--dry-run') && flags.has('--verify-imports')),
    approved: flags.has(APPROVAL_FLAG),
    keepTemp: flags.has('--keep-temp'),
    workdir,
    workdirExplicit,
    projectDir,
    projectExplicit,
    scratchVault,
    scratchVaultExplicit,
    provider: values['--provider'] ? String(values['--provider']).trim().toLowerCase() : (defaults.provider ?? undefined),
    model: values['--model'] ? String(values['--model']).trim() : (defaults.model ?? ''),
    maxTurns,
    maxProcesses,
    perTurnTimeoutMs,
    hardTimeoutMs,
    hardTimeoutGraceMs: DEFAULT_HARD_STOP_GRACE_MS,
  };
}

/**
 * Pure evaluator for title sync based STRICTLY on the driver's own returned `renameResult`
 * (`{ synced: boolean, title: string }`) — NEVER counting `facade.getRoutingStats().renames`
 * (which increments before the driver executes).
 */
export function evaluateTitleSyncEvidence({
  requestedTitle,
  localTitle,
  renameResult,
  renameError = null,
  requireNativeSync = true,
  unsupportedReason = '',
}) {
  const localTitleUpdated = localTitle === requestedTitle;
  if (renameError) {
    const errMsg = renameError instanceof Error ? renameError.message : String(renameError);
    return {
      ok: false,
      titleSynced: false,
      localTitleUpdated,
      requestedTitle,
      syncedTitle: null,
      reason: `Driver rename threw an error: ${errMsg}`,
    };
  }
  if (!renameResult || typeof renameResult !== 'object' || typeof renameResult.synced !== 'boolean') {
    return {
      ok: false,
      titleSynced: false,
      localTitleUpdated,
      requestedTitle,
      syncedTitle: null,
      reason: 'Driver did not return a rename result with a boolean synced field.',
    };
  }
  const syncedTitle = typeof renameResult.title === 'string' ? renameResult.title : null;
  if (renameResult.synced === true) {
    const titleMatched = localTitleUpdated && syncedTitle === requestedTitle;
    return {
      ok: titleMatched,
      titleSynced: titleMatched,
      localTitleUpdated,
      requestedTitle,
      syncedTitle,
      reason: titleMatched
        ? 'Driver confirmed native title sync (renameResult.synced === true).'
        : `Driver returned synced=true, but title mismatched (expected '${requestedTitle}', local='${String(localTitle)}', synced='${String(syncedTitle)}').`,
    };
  }
  const why = unsupportedReason || 'Driver returned renameResult.synced === false; native provider title was NOT synced (local title only).';
  return {
    ok: !requireNativeSync && localTitleUpdated,
    titleSynced: false,
    localTitleUpdated,
    requestedTitle,
    syncedTitle,
    reason: why,
  };
}

/**
 * Calls `managed.rename(sessionId, title)` through the real production path while capturing the
 * exact `{ synced, title }` returned by `facade.renameConversation` (which `ManagedSessions.rename` drops).
 */
export async function renameAndCaptureDriverResult(managed, facade, sessionId, title) {
  let renameResult = null;
  let renameError = null;
  const origRename = facade.renameConversation.bind(facade);
  facade.renameConversation = async (...args) => {
    try {
      const res = await origRename(...args);
      renameResult = res;
      return res;
    } catch (err) {
      renameError = err;
      throw err;
    }
  };
  try {
    const session = await managed.rename(sessionId, title);
    return { session, renameResult, renameError };
  } catch (err) {
    return { session: null, renameResult, renameError: renameError ?? err };
  } finally {
    facade.renameConversation = origRename;
  }
}

export async function loadServerModules(scriptRelPath) {
  try {
    const [configMod, appMod, v3Mod] = await Promise.all([
      import('../../server/config.ts'),
      import('../../server/app.ts'),
      import('../../server/providers/v3/index.ts'),
    ]);
    return {
      loadConfig: configMod.loadConfig,
      createContext: appMod.createContext,
      ProviderV3Facade: v3Mod.ProviderV3Facade,
    };
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    const msg = err instanceof Error ? err.message : String(err);
    if (
      code === 'ERR_UNKNOWN_FILE_EXTENSION'
      || code === 'ERR_MODULE_NOT_FOUND'
      || msg.includes('Unknown file extension ".ts"')
      || msg.includes('Unexpected token')
    ) {
      throw new Error(
        `Server TypeScript modules require the tsx loader. Re-run with:\n  node --import tsx ${scriptRelPath} ...`,
      );
    }
    throw err;
  }
}

export async function closeLiveContext(ctx) {
  const errors = [];
  const step = async (fn) => {
    try {
      await fn();
    } catch (err) {
      errors.push(err);
    }
  };
  await step(() => ctx.voice?.stop());
  await step(() => ctx.health?.stop());
  await step(() => ctx.tokenSessions?.stop());
  await step(() => ctx.terminals?.stop());
  await step(() => ctx.localModels?.shutdown());
  await step(() => ctx.localMedia?.shutdown());
  await step(() => ctx.activity?.stop());
  await step(() => ctx.news?.stop());
  await step(() => ctx.watchers?.stop());
  await step(() => ctx.rooms?.stop());
  await step(() => ctx.collab?.stop());
  const dispatches = step(() => ctx.orchestration?.stop());
  await step(() => ctx.agents?.managed?.shutdown());
  await dispatches;
  await step(() => ctx.nativeHosts?.stop());
  await step(() => ctx.providers?.runner?.shutdown());
  if (errors.length > 0) {
    throw new Error(`Context shutdown encountered errors: ${errors.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')}`);
  }
}

export async function closeWithTimeout(closeFn, timeoutMs = DEFAULT_HARD_STOP_GRACE_MS) {
  if (typeof closeFn !== 'function') return { closed: true, timedOut: false };
  let timer = null;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => closeFn()).then(() => ({ closed: true, timedOut: false })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ closed: false, timedOut: true }), Math.max(0, timeoutMs));
      }),
    ]);
    return result;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function buildProviderConfig({ provider, wiringOnly }) {
  if (wiringOnly) {
    return {
      allowManagedSessions: true,
      claudeBinary: 'definitely-not-a-real-binary-aos-claude',
      codexBinary: 'definitely-not-a-real-binary-aos-codex',
      antigravityBinary: 'definitely-not-a-real-binary-aos-agy',
      grokBinary: 'definitely-not-a-real-binary-aos-grok',
      opencodeBinary: 'definitely-not-a-real-binary-aos-opencode',
      hermesBinary: 'definitely-not-a-real-binary-aos-hermes',
    };
  }
  const base = { allowManagedSessions: true };
  if (provider === 'codex' || provider === 'all') {
    base.codexManagedRoute = { account: 'chatgpt', modelProvider: 'openai' };
  }
  if (provider === 'claude' || provider === 'all') {
    const subscriptionRoute = { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' };
    base.claudeManagedAuth = 'provider-approved';
    base.claudeManagedRoute = subscriptionRoute;
    base.claudeManagedRouteChoice = { choice: 'subscription', route: subscriptionRoute };
  }
  return base;
}

/**
 * Opens a real Lattice Aspect `AppContext` wired through `ManagedSessions -> ProviderV3Facade -> V3 Drivers`
 * on an isolated, marker-verified temp `dataDir` strictly inside `os.tmpdir()`.
 * Never touches V1, ports 4870-4875, or real user data.
 */
export async function openLiveContext({
  scriptRelPath,
  workdir,
  projectDir,
  scratchVault,
  provider = 'codex',
  wiringOnly = false,
  projectName = 'Lattice V3 Live Check Project',
  projectId = 'live-check-project',
  dirManager,
  allowExistingMatchingRun = false,
  turnBudget,
  boot = 1,
  setupHooks,
}) {
  const mgr = dirManager ?? createRunDirectoryManager({
    runId: generateFreshRunId(provider),
    script: scriptRelPath,
  });

  // Validate ALL supplied paths BEFORE creating any directory so a rejected secondary path
  // never leaves behind a half-created primary folder.
  assertStrictTmpPath(workdir, { label: '--workdir', tmpDir: mgr.tmpDir });
  if (projectDir) assertStrictTmpPath(projectDir, { label: '--project', tmpDir: mgr.tmpDir });
  if (scratchVault) assertStrictTmpPath(scratchVault, { label: '--scratch-vault', tmpDir: mgr.tmpDir });

  const safeRoot = mgr.createDir(workdir, 'workdir', { allowExistingMatchingRun, label: '--workdir' });
  const dataDir = mgr.createDir(path.join(safeRoot, 'data'), 'data', { allowExistingMatchingRun, label: 'dataDir' });
  const indexesDir = mgr.createDir(path.join(safeRoot, 'indexes'), 'indexes', { allowExistingMatchingRun, label: 'indexesDir' });
  const attachmentsRoot = mgr.createDir(path.join(safeRoot, 'attachments'), 'attachments', { allowExistingMatchingRun, label: 'attachmentsRoot' });
  const worktreeRoot = mgr.createDir(path.join(safeRoot, 'worktrees'), 'worktrees', { allowExistingMatchingRun, label: 'worktreeRoot' });
  const resolvedProjectDir = mgr.createDir(
    projectDir ?? path.join(safeRoot, 'project'),
    'project',
    { allowExistingMatchingRun, label: '--project' },
  );
  const resolvedVaultDir = mgr.createDir(
    scratchVault ?? path.join(safeRoot, 'scratch-vault'),
    'scratch-vault',
    { allowExistingMatchingRun, label: '--scratch-vault' },
  );

  const prevV3Env = process.env.LATTICE_NATIVE_PROVIDER_V3;
  const prevTestAllowEnv = process.env.LATTICE_TEST_ALLOW_PROVIDER_V3;
  const envStrip = setupHooks?.preserveProviderEnv === true
    ? { strippedNames: [], restore: () => {} }
    : stripInheritedClaudeAnthropicEnv(process.env);
  process.env.LATTICE_NATIVE_PROVIDER_V3 = 'on';

  const restoreEnv = () => {
    envStrip.restore();
    if (prevV3Env === undefined) delete process.env.LATTICE_NATIVE_PROVIDER_V3;
    else process.env.LATTICE_NATIVE_PROVIDER_V3 = prevV3Env;
    if (prevTestAllowEnv === undefined) delete process.env.LATTICE_TEST_ALLOW_PROVIDER_V3;
    else process.env.LATTICE_TEST_ALLOW_PROVIDER_V3 = prevTestAllowEnv;
  };

  let ctx;
  try {
    const { loadConfig, createContext } = await loadServerModules(scriptRelPath);

    const bootInfo = {
      boot,
      provider,
      workdir: safeRoot,
      dataDir,
      projectDir: resolvedProjectDir,
      vaultDir: resolvedVaultDir,
    };
    const extraProviderConfig = typeof setupHooks?.providerConfig === 'function'
      ? await setupHooks.providerConfig(bootInfo)
      : setupHooks?.providerConfig;
    const nativeHostsOptions = typeof setupHooks?.nativeHostsOptions === 'function'
      ? await setupHooks.nativeHostsOptions(bootInfo)
      : setupHooks?.nativeHostsOptions;

    const config = loadConfig({
      repoRoot: safeRoot,
      dataDir,
      indexesDir,
      vaultPath: resolvedVaultDir,
      roots: [safeRoot, resolvedProjectDir, resolvedVaultDir],
      port: 4888,
      clientDevPort: 4887,
      remotePort: 4890,
      attachments: { root: attachmentsRoot },
      teams: { worktreeRoot },
      local: { strataUrl: 'http://127.0.0.1:9', keyEnv: 'AOS_TEST_NO_KEY', configured: false },
      providers: {
        ...buildProviderConfig({ provider, wiringOnly }),
        ...(extraProviderConfig && typeof extraProviderConfig === 'object' ? extraProviderConfig : {}),
      },
    });
    config.vaultPath = resolvedVaultDir;
    config.roots = Array.from(new Set([safeRoot, dataDir, resolvedProjectDir, resolvedVaultDir]));

    ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true, runtimeHost: false },
      ...(nativeHostsOptions && typeof nativeHostsOptions === 'object' ? { nativeHostsOptions } : {}),
    });

    if (typeof setupHooks?.onContextCreated === 'function') {
      await setupHooks.onContextCreated(ctx, bootInfo);
    }

    // Ensure warmStart stays off so the first turn always enters ProviderV3Facade directly.
    ctx.store.mutate((s) => {
      s.preferences.warmStart = false;
    });

    const existingProject = ctx.store.state.projects.find((p) => p.id === projectId);
    if (!existingProject) {
      const nowIso = new Date().toISOString();
      ctx.store.mutate((s) => {
        s.projects.push({
          id: projectId,
          name: projectName,
          kind: 'code',
          description: 'Disposable live-check project folder',
          rootPath: resolvedProjectDir,
          tags: ['live-check'],
          archived: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      });
    }

    const managed = ctx.agents.managed;
    const facade = ctx.nativeHosts?.providerV3;
    if (!managed) {
      throw new Error('ManagedSessions failed to initialize inside AppContext.');
    }
    if (!facade) {
      throw new Error('ProviderV3Facade failed to initialize with LATTICE_NATIVE_PROVIDER_V3=on.');
    }
    if (managed.providerV3 !== facade) {
      throw new Error('ManagedSessions is not bound to ProviderV3Facade.');
    }

    if (turnBudget) {
      turnBudget.wrapManagedSend(managed);
    }

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try {
        await closeLiveContext(ctx);
      } finally {
        restoreEnv();
      }
    };

    return {
      ctx,
      managed,
      facade,
      config,
      dirManager: mgr,
      workdir: safeRoot,
      dataDir,
      projectDir: resolvedProjectDir,
      vaultDir: resolvedVaultDir,
      projectId,
      strippedEnvVarNames: [...envStrip.strippedNames],
      close,
    };
  } catch (err) {
    if (ctx) {
      await closeLiveContext(ctx).catch(() => {});
    }
    restoreEnv();
    throw err;
  }
}

/**
 * Verifies real `ManagedSessions` + `ProviderV3Facade` module loading, binding, and driver registration
 * on a fresh marker-verified temp `dataDir` with fake binaries — spawning ZERO CLIs and touching ZERO provider stores.
 */
export async function verifyWiringOnly({ checkId, scriptRelPath, expectedDriver, provider = 'codex', extraFields = {} }) {
  const runId = generateFreshRunId(`wiring-${provider}`);
  const tempRoot = generateFreshRunDir(`wiring-${provider}`);
  const dirManager = createRunDirectoryManager({ runId, script: scriptRelPath });
  let handle;
  try {
    handle = await openLiveContext({
      scriptRelPath,
      workdir: tempRoot,
      provider,
      wiringOnly: true,
      dirManager,
    });
    const status = handle.ctx.nativeHosts.status();
    const v3Status = status.providerV3;
    const routingOk = v3Status.routing === 'ready-v3-facade' || v3Status.routing === 'live-v3-facade';
    if (!v3Status.enabled || !routingOk) {
      throw new Error(`Unexpected providerV3 status during wiring check: ${JSON.stringify(v3Status)}`);
    }
    if (expectedDriver && !v3Status.registeredDrivers.includes(expectedDriver)) {
      throw new Error(`Expected V3 driver '${expectedDriver}' to be registered; got [${v3Status.registeredDrivers.join(', ')}].`);
    }
    const methodsOk = typeof handle.managed.send === 'function'
      && typeof handle.managed.rename === 'function'
      && typeof handle.managed.answer === 'function'
      && typeof handle.managed.interrupt === 'function'
      && typeof handle.facade.getRoutingStats === 'function';
    if (!methodsOk) {
      throw new Error('Required ManagedSessions / ProviderV3Facade methods are missing.');
    }
    const stats = handle.facade.getRoutingStats();
    if (stats.turnsStarted !== 0) {
      throw new Error(`Wiring check must spawn zero turns; observed turnsStarted=${stats.turnsStarted}.`);
    }
    const summary = {
      check: checkId,
      mode: 'check-wiring',
      ok: true,
      managedBoundToFacade: handle.managed.providerV3 === handle.facade,
      routing: v3Status.routing,
      registeredDrivers: v3Status.registeredDrivers,
      expectedDriver,
      routingStats: stats,
      cliSpawned: false,
      ...extraFields,
    };
    assertNoSecretsInReport(summary);
    return summary;
  } finally {
    if (handle) {
      await handle.close().catch((err) => {
        console.error(`[wiring-check] shutdown warning: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    dirManager.cleanup({ keepTemp: false });
  }
}

export async function sendAndWait(managed, sessionId, {
  idempotencyKey,
  text,
  timeoutMs = 45_000,
  pollIntervalMs = 200,
  onPendingRequest,
  turnBudget,
}) {
  if (turnBudget && !managed.send?.[BUDGET_WRAPPED]) {
    turnBudget.consume(idempotencyKey ?? 'sendAndWait');
  }
  const beforeSnap = managed.snapshot(sessionId);
  const beforeCursor = beforeSnap.cursor ?? 0;
  const answeredIds = new Set();
  const requestsSeen = [];

  const sentAction = await managed.send(sessionId, { idempotencyKey, text });
  const deadline = Date.now() + timeoutMs;

  let finalSnap = managed.snapshot(sessionId);
  while (Date.now() < deadline) {
    finalSnap = managed.snapshot(sessionId);
    for (const req of finalSnap.requests) {
      if (req.state === 'pending' && !answeredIds.has(req.id)) {
        answeredIds.add(req.id);
        requestsSeen.push({
          id: req.id,
          kind: req.kind,
          title: req.title,
          decisions: req.decisions,
          questions: req.questions,
        });
        if (onPendingRequest) {
          await onPendingRequest(req, managed);
        }
      }
    }

    const actionNow = finalSnap.actions.find((a) => a.id === sentAction.id);
    const execDone = TERMINAL_EXECUTIONS.has(finalSnap.session.execution);
    const actionSettled = actionNow && actionNow.delivery !== 'pending' && actionNow.delivery !== 'transmitting';
    if (execDone && actionSettled) {
      break;
    }
    await sleep(Math.max(10, Math.floor(pollIntervalMs)));
  }

  const finalAction = finalSnap.actions.find((a) => a.id === sentAction.id);
  if (!TERMINAL_EXECUTIONS.has(finalSnap.session.execution)) {
    await managed.interrupt(sessionId, 'Live check per-turn timeout', { cooperative: false }).catch((err) => { void err; });
    throw new Error(`Turn '${idempotencyKey}' exceeded ${timeoutMs}ms timeout (execution='${finalSnap.session.execution}').`);
  }

  const turnEvents = finalSnap.events.filter((e) => e.seq > beforeCursor);
  const textOut = turnEvents
    .filter((e) => e.kind === 'text' && typeof e.text === 'string')
    .map((e) => e.text)
    .join('');

  return {
    action: finalAction ?? sentAction,
    handledBy: finalAction?.handledBy ?? sentAction?.handledBy,
    execution: finalSnap.session.execution,
    nativeId: finalSnap.session.binding?.nativeId,
    text: textOut.trim(),
    events: turnEvents,
    requestsSeen,
    snapshot: finalSnap,
  };
}

export function assertV3TurnPassed(result, facade, providerKey, label) {
  if (result.execution !== 'finished') {
    throw new Error(`[${label}] Expected execution='finished', got '${result.execution}' (error=${result.action?.error ?? 'none'}).`);
  }
  if (result.handledBy !== 'provider-v3') {
    throw new Error(`[${label}] Expected action.handledBy='provider-v3', got '${String(result.handledBy)}'.`);
  }
  const stats = facade.getRoutingStats();
  const provStats = stats.byProvider[providerKey];
  if (!provStats || provStats.turnsCompleted < 1) {
    throw new Error(`[${label}] ProviderV3Facade routingStats missing completed turn for '${providerKey}': ${JSON.stringify(stats)}`);
  }
}

export function sha256FileIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
  } catch (err) {
    void err;
    return null;
  }
}

export function listDirNamesIfExists(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs.readdirSync(dirPath).sort();
  } catch (err) {
    void err;
    return [];
  }
}

/**
 * Executes a runner callback with full lifecycle protection:
 *   - marker-verified temp directory manager (cleaned on PASS, FAIL, thrown error, timeout, or signal)
 *   - explicit process cap + `ChildProcess.prototype.spawn` tracker
 *   - real `--max-turns` hard cap
 *   - true hard-stop deadline + `SIGINT`/`SIGTERM` handlers
 *   - output secret-pattern scan (`assertNoSecretsInReport`)
 */
export async function executeProtectedLiveRun({
  checkId,
  checkSlug,
  scriptRelPath,
  codewordPrefix,
  opts,
  receiptFilename,
  tmpDir = os.tmpdir(),
  body,
}) {
  const identity = createRunIdentity(checkSlug, codewordPrefix);
  const dirManager = createRunDirectoryManager({ runId: identity.runId, script: scriptRelPath, tmpDir });
  const processTracker = createProcessTracker({ maxProcesses: opts.maxProcesses });
  const turnBudget = createTurnBudget(opts.maxTurns);

  // Pre-validate every path AND refuse any pre-existing unmarked directory BEFORE creating any folder or hooking spawns.
  const precheckPath = (targetPath, label) => {
    const info = inspectExistingUnmarkedPath(targetPath, { runId: identity.runId, label, tmpDir });
    if (info.exists && !info.hasMatchingMarker) {
      throw codedError(
        `Refused existing ${label} '${info.canonicalPath}': already exists without a matching '${MARKER_FILENAME}' run marker for '${identity.runId}'. Pass a fresh non-existent path inside os.tmpdir() or omit the flag to auto-generate one.`,
        'UNMARKED_EXISTING_DIR',
      );
    }
    return info.canonicalPath;
  };
  const validatedWorkdir = precheckPath(opts.workdir, '--workdir');
  const validatedProject = opts.projectDir ? precheckPath(opts.projectDir, '--project') : undefined;
  const validatedScratchVault = opts.scratchVault ? precheckPath(opts.scratchVault, '--scratch-vault') : undefined;

  let activeHandle;
  const strippedEnvVarSet = new Set();
  const recordedArtifacts = new Map();

  const recordProviderStoreArtifact = (artifact) => {
    if (!artifact || typeof artifact !== 'object') return null;
    const described = describeProviderStoreArtifact(artifact);
    if (!described.nativeId) return null;
    const key = `${described.provider}:${described.sessionId ?? ''}:${described.nativeId}`;
    const existing = recordedArtifacts.get(key);
    recordedArtifacts.set(key, existing
      ? {
          ...existing,
          ...described,
          title: described.title ?? existing.title,
          storeFolder: described.storeFolder ?? existing.storeFolder,
          ...(described.transcriptPath ?? existing.transcriptPath
            ? { transcriptPath: described.transcriptPath ?? existing.transcriptPath }
            : {}),
          ...(described.encodedProjectDir ?? existing.encodedProjectDir
            ? { encodedProjectDir: described.encodedProjectDir ?? existing.encodedProjectDir }
            : {}),
          ...(described.note ?? existing.note ? { note: described.note ?? existing.note } : {}),
        }
      : described);
    return recordedArtifacts.get(key);
  };

  const captureActiveHandleArtifacts = (handle) => {
    if (!handle?.managed || typeof handle.managed.list !== 'function') return;
    try {
      for (const s of handle.managed.list()) {
        if (!s || typeof s !== 'object') continue;
        const nativeId = s.binding?.nativeId;
        if (typeof nativeId !== 'string' || !nativeId.trim()) continue;
        recordProviderStoreArtifact({
          provider: s.provider,
          sessionId: s.id,
          nativeId: nativeId.trim(),
          title: s.title,
          projectDir: handle.projectDir,
        });
      }
    } catch {
      // Best-effort capture only; never mask the original run error.
    }
  };

  const setActiveHandle = (handle) => {
    if (activeHandle && activeHandle !== handle) {
      captureActiveHandleArtifacts(activeHandle);
    }
    activeHandle = handle;
    if (Array.isArray(handle?.strippedEnvVarNames)) {
      for (const name of handle.strippedEnvVarNames) {
        if (typeof name === 'string' && name.trim()) strippedEnvVarSet.add(name);
      }
    }
  };

  const syncEmergencyCleanup = () => {
    dirManager.cleanup({ keepTemp: opts.keepTemp });
  };

  const hardStop = createHardStopController({
    timeoutMs: opts.hardTimeoutMs,
    graceMs: opts.hardTimeoutGraceMs ?? DEFAULT_HARD_STOP_GRACE_MS,
    checkId,
    getCloseFn: () => (activeHandle ? () => activeHandle.close() : undefined),
    getTrackedPids: () => processTracker.getTrackedPids(),
    onSyncCleanup: syncEmergencyCleanup,
  });
  const uninstallSignals = installSignalHandlers(hardStop);
  const spawnHook = processTracker.installSpawnHook();

  let runError = null;
  let resultPayload = null;
  let cleanupSummary = null;
  let receiptFileWritten = null;

  try {
    resultPayload = await body({
      identity,
      dirManager,
      processTracker,
      turnBudget,
      workdir: validatedWorkdir,
      projectDir: validatedProject,
      scratchVault: validatedScratchVault,
      setActiveHandle,
      recordProviderStoreArtifact,
    });
  } catch (err) {
    runError = err;
  } finally {
    hardStop.disarm();
    uninstallSignals();
    if (activeHandle) {
      captureActiveHandleArtifacts(activeHandle);
      const closed = await closeWithTimeout(() => activeHandle.close(), opts.hardTimeoutGraceMs ?? DEFAULT_HARD_STOP_GRACE_MS);
      if (closed.timedOut) {
        processTracker.killAllTracked();
      }
      activeHandle = undefined;
    }
    // Always terminate any stray tracked child processes before removing temp folders.
    processTracker.killAllTracked();
    spawnHook.restore();
    cleanupSummary = dirManager.cleanup({ keepTemp: opts.keepTemp });
  }

  const leftInProviderStore = Array.from(recordedArtifacts.values());
  const strippedEnvVarNames = Array.from(strippedEnvVarSet).sort();

  const limitsReport = {
    maxTurns: opts.maxTurns,
    turnsUsed: turnBudget.getStats().turnsUsed,
    maxProcesses: processTracker.maxProcesses,
    hardProcessCeiling: processTracker.hardCeiling,
    processesStarted: processTracker.getStats().processesStarted,
    perTurnTimeoutMs: opts.perTurnTimeoutMs,
    hardTimeoutMs: opts.hardTimeoutMs,
    hardTimeoutGraceMs: opts.hardTimeoutGraceMs ?? DEFAULT_HARD_STOP_GRACE_MS,
  };

  if (runError) {
    const failureReport = {
      check: checkId,
      status: 'FAIL',
      runId: identity.runId,
      failedAt: new Date().toISOString(),
      errorCode: runError && typeof runError === 'object' && 'code' in runError ? String(runError.code) : 'LIVE_CHECK_FAILED',
      error: runError instanceof Error ? runError.message : String(runError),
      strippedEnvVarNames,
      leftInProviderStore,
      limits: limitsReport,
      tempCleanup: cleanupSummary,
    };
    const scan = findSecretPatterns(failureReport, { forbiddenLiterals: [identity.ephemeralKey] });
    if (scan.length === 0) {
      if (runError && typeof runError === 'object') {
        runError.failureReport = failureReport;
      }
      console.error(JSON.stringify(failureReport, null, 2));
    } else {
      const redactedReport = {
        check: checkId,
        status: 'FAIL',
        runId: identity.runId,
        errorCode: 'SECRET_DETECTED_IN_FAILURE_REPORT',
        error: 'Failure output redacted because it matched secret pattern(s).',
        patternIds: Array.from(new Set(scan.map((h) => h.id))),
        strippedEnvVarNames,
        tempCleanup: cleanupSummary,
      };
      if (runError && typeof runError === 'object') {
        runError.failureReport = redactedReport;
      }
      console.error(JSON.stringify(redactedReport, null, 2));
    }
    throw runError;
  }

  const passed = resultPayload?.ok !== false;
  const receipt = {
    check: checkId,
    status: passed ? 'PASS' : 'FAIL',
    ok: passed,
    runId: identity.runId,
    completedAt: new Date().toISOString(),
    ...resultPayload,
    strippedEnvVarNames,
    ...(!passed ? { leftInProviderStore } : {}),
    limits: limitsReport,
    secretScan: {
      checked: true,
      patternsChecked: SECRET_PATTERNS.length,
      passed: true,
    },
    tempCleanup: {
      ...cleanupSummary,
      receiptFile: null,
    },
  };

  if (opts.keepTemp && receiptFilename && fs.existsSync(validatedWorkdir)) {
    receiptFileWritten = path.join(validatedWorkdir, receiptFilename);
    receipt.tempCleanup.receiptFile = receiptFileWritten;
  }

  const verified = assertNoSecretsInReport(receipt, { forbiddenLiterals: [identity.ephemeralKey] });
  if (receiptFileWritten) {
    fs.writeFileSync(receiptFileWritten, `${verified.serialized}\n`, 'utf8');
  }
  return { ok: passed, receipt, serialized: verified.serialized };
}
