// Helpers for check-isolated.mjs single 4-worker auto-rerun of failed test files (2026-12-04).
import fs from 'node:fs';
import path from 'node:path';

export const MAX_AUTO_RERUN_FILES = 50;

function normalizeRelPath(raw) {
  return String(raw ?? '').trim().replace(/\\/g, '/');
}

function isSafeRelativeFile(rel, copyRoot) {
  if (!rel || rel.startsWith('/') || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return false;
  const root = path.resolve(copyRoot);
  const full = path.resolve(root, rel);
  const relative = path.relative(root, full);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  try {
    return fs.statSync(full).isFile();
  } catch {
    return false;
  }
}

/**
 * Reads structured vitest timings JSON written by scripts/test-timings-reporter.mjs and extracts
 * sorted, unique, path-safe repo-relative test files whose state is 'failed'.
 */
export function extractFailedFilesFromTimings(timingsPath, copyRoot) {
  let report;
  try {
    report = JSON.parse(fs.readFileSync(timingsPath, 'utf8'));
  } catch (error) {
    return { ok: false, reason: `timings JSON missing or unreadable (${error?.message ?? error})`, failedFiles: [] };
  }
  if (!report || !Array.isArray(report.files)) {
    return { ok: false, reason: 'timings JSON missing files array', failedFiles: [] };
  }
  const seen = new Set();
  for (const entry of report.files) {
    if (!entry || entry.state !== 'failed') continue;
    const rel = normalizeRelPath(entry.file);
    if (!isSafeRelativeFile(rel, copyRoot)) {
      return { ok: false, reason: `unsafe or missing test file path: ${rel || '(empty)'}`, failedFiles: [] };
    }
    seen.add(rel);
  }
  return { ok: true, report, failedFiles: [...seen].sort((a, b) => a.localeCompare(b)) };
}

/**
 * Classifies the single 4-worker rerun outcome.
 * Passes ONLY when exit code is 0, no watchdog/timeout/lease stop occurred, rerun timings report 0 failures,
 * and every attempted file explicitly ran and reported state === 'passed'.
 */
export function classifyRerunOutcome({ attempted, rerunExitCode, rerunWhy, rerunTimings }) {
  const unique = Array.isArray(attempted) ? [...new Set(attempted.map(normalizeRelPath).filter(Boolean))] : [];
  if (unique.length === 0) {
    return { ok: false, passedOnRerun: [], stillFailed: [], reason: 'no files attempted' };
  }
  if (rerunWhy) {
    return { ok: false, passedOnRerun: [], stillFailed: [...unique], reason: String(rerunWhy) };
  }
  if (!rerunTimings || !Array.isArray(rerunTimings.files)) {
    return { ok: false, passedOnRerun: [], stillFailed: [...unique], reason: 'rerun timings missing or invalid' };
  }
  const stateByFile = new Map();
  for (const entry of rerunTimings.files) {
    if (!entry || typeof entry.file !== 'string') continue;
    stateByFile.set(normalizeRelPath(entry.file), entry.state);
  }
  const passedOnRerun = [];
  const stillFailed = [];
  for (const file of unique) {
    if (stateByFile.get(file) === 'passed') passedOnRerun.push(file);
    else stillFailed.push(file);
  }
  const reportedFailed = Number(rerunTimings.failed ?? 1);
  const ok = rerunExitCode === 0 && !rerunWhy && stillFailed.length === 0 && passedOnRerun.length === unique.length && reportedFailed === 0;
  return {
    ok,
    passedOnRerun,
    stillFailed,
    ...(ok
      ? {}
      : {
          reason: stillFailed.length
            ? `${stillFailed.length} file(s) still failed`
            : reportedFailed !== 0
              ? `rerun reported ${reportedFailed} failed test(s)`
              : `rerun exited with code ${rerunExitCode}`,
        }),
  };
}

const VALID_PRIORITIES = new Set(['below-normal', 'normal']);

/** Parses --priority below-normal|normal (or --priority=...) with fail-closed validation. */
export function parsePriorityFlag(argv, fallback = 'below-normal') {
  const args = Array.isArray(argv) ? argv : [];
  let value;
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i] ?? '');
    if (a === '--priority') {
      const next = args[i + 1];
      if (!next || String(next).startsWith('--')) {
        return { ok: false, error: '--priority requires a value: below-normal or normal.' };
      }
      value = String(next);
      i += 1;
    } else if (a.startsWith('--priority=')) {
      value = a.slice('--priority='.length);
    }
  }
  if (value === undefined) return { ok: true, priority: fallback };
  if (!VALID_PRIORITIES.has(value)) {
    return { ok: false, error: `Invalid --priority "${value}": expected below-normal or normal.` };
  }
  return { ok: true, priority: value };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Reads lines from a worker log base path (legacy single file if present) plus all per-PID sibling files
 * (`<basename>.<pid>`), returning entries sorted chronologically by ISO timestamp `at`.
 */
export function readWorkerLogLines(baseLogPath) {
  if (!baseLogPath) return [];
  const resolved = path.resolve(baseLogPath);
  const dir = path.dirname(resolved);
  const baseName = path.basename(resolved);
  const pidRe = new RegExp(`^${escapeRegExp(baseName)}\\.(\\d+)$`);
  const sources = [];
  if (fs.existsSync(resolved)) {
    try {
      if (fs.statSync(resolved).isFile()) sources.push({ file: resolved, order: -1 });
    } catch { /* ignore */ }
  }
  try {
    const pidFiles = [];
    for (const entry of fs.readdirSync(dir)) {
      const m = pidRe.exec(entry);
      if (!m) continue;
      pidFiles.push({ file: path.join(dir, entry), order: Number(m[1]) });
    }
    pidFiles.sort((a, b) => a.order - b.order);
    sources.push(...pidFiles);
  } catch { /* directory may not exist */ }

  const records = [];
  let seq = 0;
  for (const src of sources) {
    let lines = [];
    try { lines = fs.readFileSync(src.file, 'utf8').split(/\r?\n/).filter(Boolean); } catch { continue; }
    for (const raw of lines) {
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      records.push({ raw, parsed, seq: seq++ });
    }
  }
  records.sort((a, b) => {
    const atA = typeof a.parsed?.at === 'string' ? a.parsed.at : '';
    const atB = typeof b.parsed?.at === 'string' ? b.parsed.at : '';
    if (atA && atB && atA !== atB) return atA < atB ? -1 : 1;
    return a.seq - b.seq;
  });
  return records;
}

/**
 * The test files a worker said it started and never said it finished, from one or more worker log base paths
 * (reading both legacy single-file logs and per-PID `<base>.<pid>` logs).
 */
export function unfinishedFiles(baseLogPaths) {
  const paths = Array.isArray(baseLogPaths) ? baseLogPaths.filter(Boolean) : baseLogPaths ? [baseLogPaths] : [];
  const all = [];
  let offset = 0;
  for (const p of paths) {
    for (const rec of readWorkerLogLines(p)) {
      all.push({ ...rec, seq: offset++ });
    }
  }
  all.sort((a, b) => {
    const atA = typeof a.parsed?.at === 'string' ? a.parsed.at : '';
    const atB = typeof b.parsed?.at === 'string' ? b.parsed.at : '';
    if (atA && atB && atA !== atB) return atA < atB ? -1 : 1;
    return a.seq - b.seq;
  });
  const open = new Map();
  for (const rec of all) {
    const e = rec.parsed;
    if (!e || typeof e !== 'object') continue;
    const key = `${e.pid} ${e.file}`;
    if (e.event === 'start') open.set(key, e);
    else if (e.event === 'end') open.delete(key);
    else if (e.event === 'test' && open.has(key)) open.set(key, { ...open.get(key), test: e.test, testAt: e.at });
  }
  return [...open.values()];
}

/** Merges all per-PID and legacy worker log lines from one or more base paths into a single chronological file. */
export function exportMergedWorkerLog(baseLogPaths, destPath) {
  const paths = Array.isArray(baseLogPaths) ? baseLogPaths.filter(Boolean) : baseLogPaths ? [baseLogPaths] : [];
  const all = [];
  let offset = 0;
  for (const p of paths) {
    for (const rec of readWorkerLogLines(p)) {
      all.push({ ...rec, seq: offset++ });
    }
  }
  if (!all.length) return { written: false, lineCount: 0 };
  all.sort((a, b) => {
    const atA = typeof a.parsed?.at === 'string' ? a.parsed.at : '';
    const atB = typeof b.parsed?.at === 'string' ? b.parsed.at : '';
    if (atA && atB && atA !== atB) return atA < atB ? -1 : 1;
    return a.seq - b.seq;
  });
  fs.mkdirSync(path.dirname(path.resolve(destPath)), { recursive: true });
  fs.writeFileSync(destPath, `${all.map((r) => r.raw).join('\n')}\n`);
  return { written: true, lineCount: all.length };
}

/** Formats a timings report with one test file per line, matching scripts/test-timings-reporter.mjs. */
export function formatTimingsJson(report) {
  const { files = [], ...head } = report;
  return `${JSON.stringify(head, null, 1).replace(/\n}$/, '')},\n "files": [\n${files.map((f) => `  ${JSON.stringify(f)}`).join(',\n')}\n ]\n}\n`;
}

/**
 * Merges one or more Vitest timing reports (e.g., light + heavy buckets) into one combined timings report
 * compatible with scripts/heavy-tests.mjs and check-isolated.mjs receipts.
 */
export function mergeTimingsReports(parts, opts = {}) {
  const items = Array.isArray(parts) ? parts.filter((p) => p && p.report && Array.isArray(p.report.files)) : [];
  const byFile = new Map();
  const overlap = [];
  let tests = 0, passed = 0, failed = 0, skipped = 0, pending = 0;
  let sumWallSeconds = 0;
  let anyFailed = false;
  const buckets = {};

  for (const item of items) {
    const r = item.report;
    const bucketName = item.bucket || 'all';
    const w = item.workers ?? r.workers ?? null;
    tests += Number(r.tests) || 0;
    passed += Number(r.passed) || 0;
    failed += Number(r.failed) || 0;
    skipped += Number(r.skipped) || 0;
    pending += Number(r.pending) || 0;
    sumWallSeconds += Number(r.wallSeconds) || 0;
    if (r.reason === 'failed' || Number(r.failed) > 0) anyFailed = true;

    buckets[bucketName] = {
      workers: w,
      fileCount: r.files.length,
      wallSeconds: Math.round((Number(r.wallSeconds) || 0) * 1000) / 1000,
      workerSeconds: Math.round((Number(r.workerSeconds) || 0) * 10) / 10,
      tests: Number(r.tests) || 0,
      passed: Number(r.passed) || 0,
      failed: Number(r.failed) || 0,
      skipped: Number(r.skipped) || 0,
    };

    for (const rawEntry of r.files) {
      if (!rawEntry || typeof rawEntry.file !== 'string') continue;
      const rel = normalizeRelPath(rawEntry.file);
      if (byFile.has(rel)) {
        overlap.push(rel);
        continue;
      }
      byFile.set(rel, { ...rawEntry, file: rel });
    }
  }

  const files = [...byFile.values()].sort((a, b) => (Number(b.seconds) || 0) - (Number(a.seconds) || 0) || a.file.localeCompare(b.file));
  const workerSeconds = Math.round(files.reduce((sum, f) => sum + (Number(f.seconds) || 0), 0) * 10) / 10;
  const wallSeconds = Math.round(((opts.wallSeconds !== undefined ? Number(opts.wallSeconds) : sumWallSeconds) || 0) * 1000) / 1000;
  const workerParts = items.map((p) => p.workers ?? p.report.workers).filter((w) => w !== null && w !== undefined);
  const workers = workerParts.length === 0 ? null : workerParts.length === 1 ? workerParts[0] : workerParts.join('/');

  const report = {
    at: opts.at ?? new Date().toISOString(),
    reason: opts.reason ?? (anyFailed ? 'failed' : 'passed'),
    workers,
    wallSeconds,
    workerSeconds,
    fileCount: files.length,
    tests,
    passed,
    failed,
    skipped,
    pending,
    ...(Object.keys(buckets).length > 1 ? { buckets } : {}),
    files,
  };
  return { report, overlap };
}

/**
 * Produces a new merged timings report updated with a passing 4-worker rerun's entries, so scripts/heavy-tests.mjs
 * can consume a full run that passed via auto-rerun without failing on stale initial-pass failure states.
 */
export function applyRerunToTimings(mergedReport, rerunTimings) {
  const rerunByFile = new Map();
  for (const entry of rerunTimings?.files ?? []) {
    if (!entry || typeof entry.file !== 'string') continue;
    rerunByFile.set(normalizeRelPath(entry.file), { ...entry, file: normalizeRelPath(entry.file) });
  }
  const passedOnRerun = [];
  const files = (mergedReport.files ?? []).map((entry) => {
    const rel = normalizeRelPath(entry.file);
    const updated = rerunByFile.get(rel);
    if (!updated) return { ...entry, file: rel };
    passedOnRerun.push(rel);
    return {
      ...entry,
      ...updated,
      file: rel,
      state: 'passed',
      passedOnRerun: true,
    };
  }).sort((a, b) => (Number(b.seconds) || 0) - (Number(a.seconds) || 0) || a.file.localeCompare(b.file));

  const workerSeconds = Math.round(files.reduce((sum, f) => sum + (Number(f.seconds) || 0), 0) * 10) / 10;
  const previouslyFailed = Number(mergedReport.failed) || 0;
  return {
    ...mergedReport,
    reason: 'passed',
    workerSeconds,
    fileCount: files.length,
    passed: (Number(mergedReport.passed) || 0) + previouslyFailed,
    failed: 0,
    passedOnRerun: passedOnRerun.sort((a, b) => a.localeCompare(b)),
    files,
  };
}
