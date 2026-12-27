// Licence allow-list over package-lock.json (Herdr review H0, 2026-11-06). Pattern after herdr-core ad23942's cargo-deny
// licence allow-list (Apache-2.0); design only, no text copied.
//
//   node scripts/licences.mjs                   fails (exit 1) with one line per package whose licence is not allowed
//   node scripts/licences.mjs --notices         also lists runtime packages under a licence beyond the plain permissive set
//                                               that THIRD_PARTY_NOTICES.md does not name (report only unless strict)
//   node scripts/licences.mjs --strict-notices  fails (exit 1) if THIRD_PARTY_NOTICES.md is missing or any mandatory
//                                               runtime notice gap remains (also enabled by AOS_STRICT_NOTICES=1)
//
// Offline: it reads the lock and, where the installed copy is the same version, that package's own package.json
// (`license`, or the old `licenses` array). An app-made worktree has no node_modules of its own, so the nearest parent
// folder that has one is used, as Node itself would. SPDX expressions are honoured: an OR passes when any side is
// allowed, an AND only when every side is. Copyleft (GPL, LGPL, AGPL, SSPL, EUPL, CC-BY-SA and the like), "UNLICENSED",
// a missing licence and anything not on the list fail. MPL-2.0 is allowed but reported: it is file-level copyleft, so a
// copied or changed MPL file stays MPL. Adding a licence or an exception here is the owner’s decision.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Every licence the lock held on 2026-11-06, plus the common permissive ones the review named. */
export const ALLOWED = new Set([
  'MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'Unlicense', 'CC0-1.0', 'BlueOak-1.0.0', 'Python-2.0', 'Zlib',
  'CC-BY-4.0', // caniuse-lite's data (attribution only)
  'OFL-1.1', // the Inter, JetBrains Mono and Outfit fonts: ship the licence with them; no reuse of the font names on changed fonts
  'WTFPL', // truncate-utf8-bytes, and one side of two dual licences, in electron-builder's tree
  'MPL-2.0', // allowed, reported as file-level copyleft
]);
/** Allowed, but printed as a note every run. */
export const REPORTED = new Map([['MPL-2.0', 'file-level copyleft: a copied or changed MPL file stays MPL']]);
/** Named failures, so the line says why rather than only "not on the list". */
const COPYLEFT = /^(A?GPL|LGPL|SSPL|EUPL|CC-BY-SA|CC-BY-NC|OSL|CPAL|RPL|Sleepycat)/i;
/**
 * Packages whose licence is not an SPDX id, each pinned to its exact licence string so a change fails. The Claude Agent
 * SDK is Anthropic's commercial terms (THIRD_PARTY_NOTICES.md, "Unified Agent System dependencies"), chosen by the owner.
 */
export const EXCEPTIONS = [
  { name: /^@anthropic-ai\/claude-agent-sdk(-(darwin|linux|win32)-(arm64|x64)(-musl)?)?$/, licence: /^SEE LICENSE IN (README|LICENSE)\.md$/, why: 'Anthropic commercial terms, noted in THIRD_PARTY_NOTICES.md' },
];
/** Plainly permissive: no notice beyond the usual copyright line is worth calling out. */
const PLAIN = new Set(['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'Unlicense', 'CC0-1.0', 'BlueOak-1.0.0', 'Zlib', 'Python-2.0', 'WTFPL']);

/** The licence as written: a string, `{ type }`, or the old `licenses` array (alternatives, so joined with OR). */
export function licenceOf(pkg) {
  if (!pkg) return undefined;
  const one = (l) => (typeof l === 'string' ? l : l && typeof l.type === 'string' ? l.type : undefined);
  if (pkg.license !== undefined) return one(pkg.license);
  if (Array.isArray(pkg.licenses) && pkg.licenses.length) { const all = pkg.licenses.map(one); return all.every(Boolean) ? (all.length > 1 ? `(${all.join(' OR ')})` : all[0]) : undefined; }
  return undefined;
}

/** Evaluates an SPDX expression: returns the ids that decided it, or the failing ids. Unparseable text fails as a whole. */
export function evaluate(expr, allowed = ALLOWED) {
  const tokens = String(expr).replace(/[()]/g, (m) => ` ${m} `).trim().split(/\s+/);
  let i = 0;
  const atom = () => {
    const t = tokens[i++];
    if (t === '(') { const r = or(); if (tokens[i++] !== ')') throw new Error('unbalanced'); return r; }
    if (!t || /^(AND|OR|WITH|\))$/i.test(t)) throw new Error('unexpected token');
    let id = t.replace(/\+$/, '');
    if (/^WITH$/i.test(tokens[i] ?? '')) { i += 2; } // an exception only widens what the licence allows
    id = id.replace(/-(only|or-later)$/, '');
    return allowed.has(id) ? { ok: true, used: [id], bad: [] } : { ok: false, used: [], bad: [id] };
  };
  const and = () => { let r = atom(); while (/^AND$/i.test(tokens[i] ?? '')) { i++; const s = atom(); r = { ok: r.ok && s.ok, used: [...r.used, ...s.used], bad: [...r.bad, ...s.bad] }; } return r; };
  const or = () => { let r = and(); while (/^OR$/i.test(tokens[i] ?? '')) { i++; const s = and(); r = r.ok ? r : s.ok ? s : { ok: false, used: [], bad: [...r.bad, ...s.bad] }; } return r; };
  try { const r = or(); if (i !== tokens.length) throw new Error('trailing'); return r; } catch { return { ok: false, used: [], bad: [String(expr)] }; }
}

const nameOf = (key, entry) => entry.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);

/**
 * The core check. `lock` is the parsed package-lock.json; `readInstalled(key)` returns the installed package.json for a
 * lock key (or undefined). Returns failures (one per package), notes (allowed but reported) and the packages seen.
 */
export function checkLicences(lock, readInstalled = () => undefined, { allowed = ALLOWED, exceptions = EXCEPTIONS } = {}) {
  const failures = [], notes = [], seen = [];
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (!key || entry.link) continue;
    const name = nameOf(key, entry), installed = readInstalled(key);
    const fromInstalled = installed && installed.version === entry.version ? licenceOf(installed) : undefined;
    const licence = fromInstalled ?? licenceOf(entry);
    seen.push({ key, name, version: entry.version, licence, dev: !!entry.dev });
    const at = `${name}@${entry.version}${entry.dev ? ' (dev)' : ''}`;
    if (!licence || !licence.trim()) { failures.push(`${at}: no licence declared`); continue; }
    if (/^UNLICENSED$/i.test(licence.trim())) { failures.push(`${at}: UNLICENSED (proprietary, no grant)`); continue; }
    if (exceptions.some((e) => e.name.test(name) && e.licence.test(licence))) continue;
    const r = evaluate(licence, allowed);
    if (!r.ok) { const copyleft = r.bad.filter((b) => COPYLEFT.test(b)); failures.push(`${at}: ${licence} ${copyleft.length ? `is copyleft (${copyleft.join(', ')})` : 'is not on the allow-list'}`); continue; }
    for (const id of r.used) if (REPORTED.has(id)) notes.push(`${at}: ${id}, ${REPORTED.get(id)}`);
  }
  return { failures, notes, seen };
}

/** The nearest folder at or above `root` that has a node_modules, as Node's own resolution would find it. */
export function modulesRoot(root) {
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'node_modules'))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

/** Runtime packages under a licence beyond the plain permissive set that the notices file does not name (exceptions are reviewed already). */
export function noticesGaps(seen, notices, exceptions = EXCEPTIONS) {
  return seen.filter((p) => !p.dev && p.licence && !evaluate(p.licence, PLAIN).ok && !exceptions.some((e) => e.name.test(p.name) && e.licence.test(p.licence)) && !notices.includes(p.name)).map((p) => `${p.name}@${p.version}: ${p.licence}`);
}

/** Reads `noticesPath` and checks whether any non-plain runtime package is missing from it. */
export function checkNoticesFile(seen, noticesPath, { exceptions = EXCEPTIONS } = {}) {
  if (!noticesPath || !fs.existsSync(noticesPath)) {
    return { ok: false, missingFile: true, gaps: [], error: `missing required notices file: ${noticesPath}` };
  }
  let text;
  try {
    text = fs.readFileSync(noticesPath, 'utf8');
  } catch (error) {
    return { ok: false, missingFile: true, gaps: [], error: `could not read notices file ${noticesPath} (${error?.message ?? 'unknown error'})` };
  }
  const gaps = noticesGaps(seen, text, exceptions);
  return {
    ok: gaps.length === 0,
    missingFile: false,
    gaps,
    ...(gaps.length ? { error: `${gaps.length} runtime package(s) missing from ${path.basename(noticesPath)}` } : {}),
  };
}

/**
 * Runs the full offline npm + Cargo licence check for `repo` and optionally validates THIRD_PARTY_NOTICES.md.
 * When `strictNotices` is true, a missing notices file or any entry in `noticesGaps` fails the audit.
 */
export function auditRepositoryLicences(repo, {
  allowed = ALLOWED,
  exceptions = EXCEPTIONS,
  requireCargo = false,
  checkNotices = false,
  strictNotices = false,
  noticesPath = path.join(repo, 'THIRD_PARTY_NOTICES.md'),
  runMetadata,
} = {}) {
  const lock = JSON.parse(fs.readFileSync(path.join(repo, 'package-lock.json'), 'utf8'));
  const base = modulesRoot(repo);
  const readInstalled = (key) => { if (!base) return undefined; try { return JSON.parse(fs.readFileSync(path.join(base, key, 'package.json'), 'utf8')); } catch { return undefined; } };
  const npm = checkLicences(lock, readInstalled, { allowed, exceptions });
  const cargo = checkCargoLicences(repo, { allowed, exceptions, requireCargo, runMetadata });
  const failures = [...npm.failures, ...cargo.failures];
  const notes = [...npm.notes, ...cargo.notes];
  const seen = [...npm.seen, ...cargo.seen];
  const wantNotices = checkNotices || strictNotices;
  const noticeCheck = wantNotices ? checkNoticesFile(seen, noticesPath, { exceptions }) : undefined;
  const noticeFailures = [];
  if (strictNotices && noticeCheck) {
    if (noticeCheck.missingFile) noticeFailures.push(noticeCheck.error);
    for (const g of noticeCheck.gaps) noticeFailures.push(`not in ${path.basename(noticesPath)}: ${g}`);
  }
  return {
    npm,
    cargo,
    failures,
    notes,
    seen,
    noticeCheck,
    noticeFailures,
    ok: failures.length === 0 && noticeFailures.length === 0,
  };
}

/** Finds every Cargo.toml under native/ (one level deep). */
export function findCargoManifests(repo) {
  const nativeDir = path.join(repo, 'native');
  if (!fs.existsSync(nativeDir)) return [];
  const manifests = [];
  for (const entry of fs.readdirSync(nativeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'target') continue;
    const manifest = path.join(nativeDir, entry.name, 'Cargo.toml');
    if (fs.existsSync(manifest)) manifests.push(manifest);
  }
  return manifests.sort();
}

/**
 * Checks Cargo crate licences for native crates under `native/` against the exact same ALLOWED set and EXCEPTIONS
 * used for npm packages. Uses `cargo metadata --format-version 1 --locked --offline` so it stays offline and never
 * mutates Cargo.lock. Missing Cargo.lock fails; if `cargo` is unavailable on a non-Rust host, reports a note unless
 * `requireCargo` is true.
 */
export function checkCargoLicences(repo, { allowed = ALLOWED, exceptions = EXCEPTIONS, requireCargo = false, runMetadata } = {}) {
  const failures = [], notes = [], seen = [];
  const manifests = findCargoManifests(repo);
  const execMeta = runMetadata ?? ((manifestPath) => {
    const out = execFileSync('cargo', ['metadata', '--format-version', '1', '--locked', '--offline', '--manifest-path', manifestPath], { encoding: 'utf8', timeout: 30_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(out);
  });
  for (const manifest of manifests) {
    const rel = path.relative(repo, manifest).replace(/\\/g, '/');
    const lockPath = path.join(path.dirname(manifest), 'Cargo.lock');
    if (!fs.existsSync(lockPath)) {
      failures.push(`${rel}: missing Cargo.lock (native dependencies must be pinned)`);
      continue;
    }
    let meta;
    try {
      meta = execMeta(manifest);
    } catch (error) {
      if (error && error.code === 'ENOENT' && !requireCargo) {
        notes.push(`${rel}: cargo not installed; skipped offline Cargo metadata licence check`);
        continue;
      }
      failures.push(`${rel}: cargo metadata --locked --offline failed (${error?.message ?? 'unknown error'})`);
      continue;
    }
    const workspaceIds = new Set(meta.workspace_members ?? []);
    for (const pkg of meta.packages ?? []) {
      if (workspaceIds.has(pkg.id) && !pkg.source) continue;
      const name = pkg.name, version = pkg.version;
      const rawLicence = typeof pkg.license === 'string' ? pkg.license.trim() : '';
      // Cargo legacy slash syntax ("MIT/Apache-2.0") is equivalent to SPDX OR.
      const licence = rawLicence.includes('/') && !/\b(AND|OR)\b/.test(rawLicence) ? rawLicence.split('/').map((s) => s.trim()).join(' OR ') : rawLicence;
      seen.push({ key: `cargo:${name}@${version}`, name, version, licence, dev: false, ecosystem: 'cargo' });
      const at = `cargo:${name}@${version}`;
      if (!licence) { failures.push(`${at}: no licence declared`); continue; }
      if (/^UNLICENSED$/i.test(licence)) { failures.push(`${at}: UNLICENSED (proprietary, no grant)`); continue; }
      if (exceptions.some((e) => e.name.test(name) && e.licence.test(licence))) continue;
      const r = evaluate(licence, allowed);
      if (!r.ok) { const copyleft = r.bad.filter((b) => COPYLEFT.test(b)); failures.push(`${at}: ${licence} ${copyleft.length ? `is copyleft (${copyleft.join(', ')})` : 'is not on the allow-list'}`); continue; }
      for (const id of r.used) if (REPORTED.has(id)) notes.push(`${at}: ${id}, ${REPORTED.get(id)}`);
    }
  }
  return { failures, notes, seen };
}

function cliArg(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  const prefix = `${flag}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function main() {
  const argv = process.argv.slice(2);
  const defaultRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const repo = path.resolve(cliArg(argv, '--repo') ?? defaultRepo);
  const noticesOverride = cliArg(argv, '--notices-file');
  const noticesPath = noticesOverride ? path.resolve(noticesOverride) : path.join(repo, 'THIRD_PARTY_NOTICES.md');
  const strictNotices = argv.includes('--strict-notices') || process.env.AOS_STRICT_NOTICES === '1';
  const checkNotices = argv.includes('--notices') || strictNotices;
  const requireCargo = argv.includes('--require-cargo');
  const report = auditRepositoryLicences(repo, { requireCargo, checkNotices, strictNotices, noticesPath });
  for (const n of report.notes) console.log(`note: ${n}`);
  if (report.noticeCheck) {
    if (report.noticeCheck.missingFile && !strictNotices) console.error(report.noticeCheck.error);
    for (const g of report.noticeCheck.gaps) console.log(`not in ${path.basename(noticesPath)}: ${g}`);
  }
  for (const f of report.failures) console.error(`licence: ${f}`);
  for (const nf of report.noticeFailures) console.error(`notices: ${nf}`);
  if (!report.ok) {
    if (report.failures.length) console.error(`licences: ${report.failures.length} of ${report.seen.length} packages fail the allow-list (scripts/licences.mjs). Adding a licence or an exception is the maintainer's decision.`);
    if (report.noticeFailures.length) console.error(`notices: ${report.noticeFailures.length} unresolved notice gate failure(s) (--strict-notices). Update ${path.basename(noticesPath)} before packaging.`);
    process.exit(1);
  }
  const noticeSuffix = !report.noticeCheck ? '' : report.noticeCheck.missingFile ? '; notices file missing' : `; ${report.noticeCheck.gaps.length} notice gap${report.noticeCheck.gaps.length === 1 ? '' : 's'}`;
  console.log(`licences: ${report.npm.seen.length} npm packages and ${report.cargo.seen.length} Cargo crates, all allowed${noticeSuffix}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
