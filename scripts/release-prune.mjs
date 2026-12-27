// Pruning install snapshots (upgrade plan 1.6, 2026-11-10). Read docs/UPGRADE-ROLLBACK.md, "Pruning snapshots".
//
// Every install takes a snapshot named <stamp>-pre-install in the backups folder, and nothing ever removed one. This
// decides which of them can go, and deletes them only when told to. release.mjs prune and pin use it; the app loads it
// too (server/system/snapshots.ts) for System's line about what a prune would free, and only ever plans.
//
// What is kept, always:
//   - the newest N automatic snapshots (--keep, 10 unless given);
//   - every snapshot with a label of its own (snapshot --label <name>): only the automatic pre-install ones are pruned;
//   - a snapshot named in --pin, or holding a pin file (release.mjs pin <snapshot>);
//   - the snapshot the last completed install rolls back to, and the one the build now in dist was installed after;
//   - a snapshot taken from another checkout than the one this is run for (so a run from a worktree deletes none);
//   - a snapshot that holds uncommitted work found nowhere else: a file that was changed or untracked when the snapshot
//     was taken, whose bytes are in no commit of the repository and are not the checkout's file now;
//   - a snapshot holding a link (none is expected): nothing is ever deleted through one.
// Anything in the folder that is not a snapshot (a restore point, a bundle, a folder kept by hand) is never touched.
// Planning reads; only applyPrune deletes, and it checks each folder again before it does.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/**
 * The checkout a worktree belongs to (its main one), so a run from any worktree finds the same snapshots; the folder
 * itself when it is not the top of a git checkout (a copy without .git that happens to sit inside another repository,
 * such as a user profile that is one, is its own).
 */
export function mainCheckout(repo = here) {
  const same = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
  try {
    const [top, common] = execFileSync('git', ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, windowsHide: true }).trim().split(/\r?\n/);
    if (!top || !common || !same(top, fs.realpathSync.native(repo))) return repo;
    return path.dirname(path.resolve(common));
  } catch { return repo; }
}
/**
 * Where the snapshots are when no --backups names a folder: AGENTIC_OS_BACKUPS, else "<checkout>-Backups" beside the main
 * checkout, as server/lib/user-paths.ts (defaultBackupsRoot) says for the app (upgrade plan 5.1: no folder of one PC is
 * written here; for a checkout where release.mjs always kept them, it is the same folder). Every test file sets the first
 * to a folder of its own (server/__tests__/temp-sandbox.ts), so no test reads the real one.
 */
export const defaultBackups = (env = process.env, repo = here) => {
  if (env.AGENTIC_OS_BACKUPS) return env.AGENTIC_OS_BACKUPS;
  const root = path.resolve(mainCheckout(repo));
  return path.join(path.dirname(root), `${path.basename(root)}-Backups`);
};
export const AUTO_LABEL = 'pre-install';
export const PIN_FILE = 'pinned.json';
export const PRUNE_LOG = 'prune-log.jsonl';
const SNAPSHOT_NAME = /^(\d{8})-(\d{6})-([A-Za-z0-9-]{1,40})$/;
const MAX_DIRTY_FILE = 64 * 1024 * 1024;

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };
const key = (p) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
const isLink = (file) => { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } };

export function formatBytes(n) {
  if (!Number.isFinite(n)) return 'not measured';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} kB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(n < 10 * 1024 ** 2 ? 1 : 0)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

/** A folder's size, counted with lstat. A link (a junction or a symbolic link) is named and never followed. complete: false when it stopped at the deadline or could not read something. */
export function measure(dir, deadline = Infinity) {
  let bytes = 0, files = 0, complete = true;
  const links = [], stack = [dir];
  while (stack.length) {
    if (Date.now() > deadline) { complete = false; break; }
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { complete = false; continue; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isSymbolicLink() || (e.isDirectory() && isLink(full))) { links.push(path.relative(dir, full)); continue; }
      if (e.isDirectory()) { stack.push(full); continue; }
      try { bytes += fs.lstatSync(full).size; files++; } catch { complete = false; }
    }
  }
  return { bytes, files, links, complete };
}

/** The fingerprint release.mjs gives a build (identity().dist): every file under dist by its hash. Undefined when dist holds no file. */
export function distFingerprint(dist) {
  const files = {};
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) files[path.relative(dist, full).replace(/\\/g, '/')] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(dist);
  if (!Object.keys(files).length) return undefined;
  return crypto.createHash('sha256').update(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n')).digest('hex');
}

/** A path as git status writes it: quoted, C style, when it has special characters. */
function unquote(p) {
  if (!(p.length >= 2 && p.startsWith('"') && p.endsWith('"'))) return p;
  const s = p.slice(1, -1), bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') { bytes.push(...Buffer.from(s[i], 'utf8')); continue; }
    const n = s[++i] ?? '';
    if (n >= '0' && n <= '7') { bytes.push(parseInt(s.slice(i, i + 3), 8) & 255); i += 2; }
    else bytes.push({ n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 }[n] ?? n.charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The paths git-status.txt (porcelain v1, every untracked file listed) names as changed or untracked, without the deletions. */
export function dirtyPaths(statusText) {
  const out = [];
  for (const line of statusText.split(/\r?\n/)) {
    if (line.length < 4 || line.startsWith('!!')) continue;
    const xy = line.slice(0, 2);
    let rest = line.slice(3);
    // a rename or copy reads "old -> new": the new path is where its bytes are
    if (xy[0] === 'R' || xy[0] === 'C') { const i = rest.lastIndexOf(' -> '); if (i !== -1) rest = rest.slice(i + 4); }
    // a deletion left no bytes in the snapshot: there is nothing of it to lose
    if (xy.includes('D')) continue;
    out.push(unquote(rest));
  }
  return out;
}

/** What git can still give back: every object reachable from a branch, a tag, a remote branch or the stash. Read once per plan, and only when a snapshot needs it. */
function reachableObjects(repo) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  const run = (args) => execFileSync('git', ['-C', repo, '--no-optional-locks', ...args], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, timeout: 120_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env });
  try {
    const format = run(['rev-parse', '--show-object-format']).trim();
    if (format !== 'sha1' && format !== 'sha256') return undefined;
    const ids = new Set();
    for (const line of run(['rev-list', '--objects', '--all']).split('\n')) if (line) ids.add(line.slice(0, format === 'sha1' ? 40 : 64));
    return { format, ids };
  } catch { return undefined; }
}
const blobId = (format, bytes) => crypto.createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/**
 * The files a snapshot holds that were uncommitted when it was taken and are found nowhere else now: not the checkout's
 * file at that path (the same bytes), and in no commit (as they are, or with the line endings git stores). Anything that
 * cannot be checked counts as found nowhere else, so the snapshot is kept.
 */
function uniqueDirty(snapshot, repo, objects) {
  const file = path.join(snapshot.path, 'git-status.txt');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; } // taken from a folder that is no git checkout: it recorded nothing as uncommitted
  const unique = [];
  for (const rel of dirtyPaths(text)) {
    const kept = path.join(snapshot.path, 'source', rel);
    let bytes;
    try { const st = fs.lstatSync(kept); if (!st.isFile() || st.size > MAX_DIRTY_FILE) { unique.push(rel); continue; } bytes = fs.readFileSync(kept); } catch { unique.push(rel); continue; }
    try { if (repo && fs.readFileSync(path.join(repo, rel)).equals(bytes)) continue; } catch { /* not in the checkout now */ }
    const known = repo ? objects() : undefined;
    if (known) {
      if (known.ids.has(blobId(known.format, bytes))) continue;
      // a text file is committed with LF where the checkout has CRLF (core.autocrlf): the same content
      if (!bytes.includes(0) && bytes.includes('\r\n') && known.ids.has(blobId(known.format, Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')))) continue;
    }
    unique.push(rel);
  }
  return unique;
}

/**
 * Which snapshots a prune would delete and which it keeps, each with why. Reads only. sizes: also measure every entry
 * (and find links); known: sizes measured before, by name, so a second look does not walk them again; deadline: when to
 * stop measuring (what is left reads as not measured, and is never deleted unmeasured).
 */
export function prunePlan({ backups = defaultBackups(), repo, keep = 10, pins = [], sizes = true, known = {}, deadline = Infinity, currentDist } = {}) {
  backups = path.resolve(backups);
  const plan = { backups, repo: repo ? path.resolve(repo) : undefined, keep, at: new Date().toISOString(), snapshots: [], other: [], unknownPins: [], totals: { snapshots: 0, automatic: 0, named: 0, bytes: 0, otherBytes: 0, keepCount: 0, deleteCount: 0, deleteBytes: 0, measured: true } };
  let names;
  try { names = fs.readdirSync(backups, { withFileTypes: true }); } catch (error) { plan.missing = `The backups folder ${backups} cannot be read (${error.code ?? error.message}).`; if (error.code === 'ENOENT') plan.folderMissing = true; plan.unknownPins = [...pins]; return plan; }
  for (const e of names) {
    const full = path.join(backups, e.name), m = SNAPSHOT_NAME.exec(e.name), folder = e.isDirectory() && !e.isSymbolicLink() && !isLink(full);
    const manifest = m && folder ? readJson(path.join(full, 'manifest.json')) : undefined;
    if (!manifest || typeof manifest !== 'object') { plan.other.push({ name: e.name, path: full, kind: folder && fs.existsSync(path.join(full, 'rollback.json')) ? 'restore point' : folder ? 'folder' : e.isSymbolicLink() || isLink(full) ? 'link' : 'file' }); continue; }
    const label = typeof manifest.label === 'string' ? manifest.label : m[3];
    plan.snapshots.push({ name: e.name, path: full, label, auto: label === AUTO_LABEL && m[3] === AUTO_LABEL, takenFrom: typeof manifest.repo === 'string' ? manifest.repo : undefined, delivered: readJson(path.join(full, 'delivered.json')), keep: true, reasons: [] });
  }
  // the stamp leads the name, so names sort by when they were taken: newest first
  plan.snapshots.sort((a, b) => b.name.localeCompare(a.name));
  const autos = plan.snapshots.filter((s) => s.auto), newest = new Set(autos.slice(0, keep).map((s) => s.name)), lastDelivered = autos.find((s) => s.delivered);
  const wanted = pins.map((p) => path.basename(String(p).replace(/[\\/]+$/, '')).toLowerCase());
  plan.unknownPins = pins.filter((p, i) => !plan.snapshots.some((s) => s.name.toLowerCase() === wanted[i]));
  let objects;
  const reachable = () => (objects === undefined ? (objects = reachableObjects(plan.repo) ?? null) : objects) ?? undefined;
  for (const s of plan.snapshots) {
    const pinFile = path.join(s.path, PIN_FILE), reasons = s.reasons;
    if (!s.auto) reasons.push(`a named snapshot (${s.label})`);
    if (fs.existsSync(pinFile)) { const note = readJson(pinFile)?.note; reasons.push(`pinned${typeof note === 'string' && note ? `: ${note.slice(0, 120)}` : ''}`); }
    if (wanted.includes(s.name.toLowerCase())) reasons.push('named with --pin');
    if (s.auto) {
      if (newest.has(s.name)) reasons.push(`one of the newest ${keep}`);
      if (s === lastDelivered) reasons.push('the last install that completed rolls back to it');
      else if (currentDist && s.delivered?.dist === currentDist) reasons.push('the build now in dist was installed after it, and rolls back to it');
      if (!plan.repo) reasons.push('no checkout was named to compare it with');
      else if (!s.takenFrom || key(s.takenFrom) !== key(plan.repo)) reasons.push(`taken from another checkout (${s.takenFrom ?? 'its manifest does not say which'})`);
      else if (!reasons.length) {
        const unique = uniqueDirty(s, plan.repo, reachable);
        if (unique.length) reasons.push(`holds uncommitted work that is in no commit and not in the checkout now: ${unique.slice(0, 3).join(', ')}${unique.length > 3 ? ` and ${unique.length - 3} more` : ''}`);
      }
    }
  }
  if (sizes) {
    for (const entry of [...plan.snapshots, ...plan.other]) {
      const before = known[entry.name];
      const m = before && Number.isFinite(before.bytes) ? { ...before, complete: true } : entry.kind === 'file' || entry.kind === 'link' ? { bytes: entry.kind === 'file' ? (fs.lstatSync(entry.path, { throwIfNoEntry: false })?.size ?? 0) : 0, files: 1, links: [], complete: true } : Date.now() > deadline ? { bytes: NaN, files: 0, links: [], complete: false } : measure(entry.path, deadline);
      entry.measured = m.complete;
      if (m.complete) { entry.bytes = m.bytes; entry.files = m.files; entry.links = m.links; }
      if (entry.reasons && m.complete && m.links.length) entry.reasons.push(`holds a link (${m.links[0]}): nothing is deleted through one`);
    }
  }
  const t = plan.totals;
  for (const s of plan.snapshots) {
    s.keep = s.reasons.length > 0;
    t.snapshots++;
    if (s.auto) t.automatic++; else t.named++;
    if (sizes && !s.measured) t.measured = false; else if (sizes) t.bytes += s.bytes;
    if (s.keep) t.keepCount++;
    else { t.deleteCount++; if (sizes && s.measured) t.deleteBytes += s.bytes; }
  }
  for (const o of plan.other) { if (sizes && !o.measured) t.measured = false; else if (sizes) t.otherBytes += o.bytes; }
  if (!sizes) t.measured = false;
  return plan;
}

/** The plan as System shows it: counts and sizes, and the kept ones counted by why. No names of files, no manifests. */
export function pruneReport(options = {}) {
  const plan = prunePlan({ ...options, currentDist: options.currentDist ?? (options.repo ? distFingerprint(path.join(options.repo, 'dist')) : undefined) });
  const why = { newest: 0, named: 0, pinned: 0, rollback: 0, uncommitted: 0, otherCheckout: 0, link: 0 };
  for (const s of plan.snapshots) {
    if (!s.keep) continue;
    const r = s.reasons.join('; ');
    if (!s.auto) why.named++;
    else if (/pinned|--pin/.test(r)) why.pinned++;
    else if (/one of the newest/.test(r)) why.newest++;
    else if (/rolls back to it/.test(r)) why.rollback++;
    else if (/another checkout/.test(r)) why.otherCheckout++;
    else if (/uncommitted work/.test(r)) why.uncommitted++;
    else why.link++;
  }
  const sizes = Object.fromEntries([...plan.snapshots, ...plan.other].filter((e) => e.measured).map((e) => [e.name, { bytes: e.bytes, files: e.files, links: e.links }]));
  return { dir: plan.backups, keep: plan.keep, at: plan.at, ...(plan.missing ? { missing: plan.missing } : {}), ...(plan.folderMissing ? { folderMissing: true } : {}), ...plan.totals, otherEntries: plan.other.length, kept: why, sizes };
}

/**
 * Deletes the snapshots a plan marked for deletion, each checked again first: an automatic snapshot, a real folder that
 * sits directly in the backups folder, measured whole with no link in it, and not pinned since. Returns what it deleted
 * and what it left, with why, and adds one line to prune-log.jsonl in the backups folder.
 */
export function applyPrune(plan, { say = () => undefined } = {}) {
  const deleted = [], left = [];
  for (const s of plan.snapshots) {
    if (s.keep) continue;
    const m = SNAPSHOT_NAME.exec(s.name), manifest = readJson(path.join(s.path, 'manifest.json'));
    const why = !m || m[3] !== AUTO_LABEL || !s.auto ? 'it is not an automatic install snapshot'
      : key(path.dirname(s.path)) !== key(plan.backups) || path.basename(s.path) !== s.name ? 'it is not directly in the backups folder'
      : isLink(s.path) || !fs.lstatSync(s.path, { throwIfNoEntry: false })?.isDirectory() ? 'it is not a real folder any more'
      : manifest?.label !== AUTO_LABEL ? 'its manifest no longer says it is an automatic snapshot'
      : fs.existsSync(path.join(s.path, PIN_FILE)) ? 'it was pinned meanwhile'
      : !s.measured || !Array.isArray(s.links) ? 'it was not measured whole, so it is not known to hold no link'
      : s.links.length ? `it holds a link (${s.links[0]})`
      : undefined;
    if (why) { left.push({ name: s.name, why }); say(`  left ${s.name}: ${why}`); continue; }
    try {
      fs.rmSync(s.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      if (fs.existsSync(s.path)) throw new Error('the folder is still there');
      deleted.push({ name: s.name, bytes: s.bytes });
      say(`  deleted ${s.name} (${formatBytes(s.bytes)})`);
    } catch (error) { left.push({ name: s.name, why: `it could not be deleted (${error.message})` }); say(`  left ${s.name}: it could not be deleted (${error.message})`); }
  }
  try { fs.appendFileSync(path.join(plan.backups, PRUNE_LOG), `${JSON.stringify({ at: new Date().toISOString(), keep: plan.keep, repo: plan.repo, deleted, left })}\n`); } catch { /* a record, never a gate */ }
  return { deleted, left, bytes: deleted.reduce((n, d) => n + (d.bytes ?? 0), 0) };
}

/** Writes the pin file into a snapshot, by its folder name or its path. A pinned snapshot is never pruned. Returns the file. */
export function pinSnapshot({ backups = defaultBackups(), snapshot, note } = {}) {
  backups = path.resolve(backups);
  if (!snapshot) throw new Error('name the snapshot: its folder name, or its path.');
  const name = path.basename(String(snapshot).replace(/[\\/]+$/, '')), dir = path.join(backups, name);
  if (!SNAPSHOT_NAME.test(name) || (path.isAbsolute(String(snapshot)) && key(path.dirname(path.resolve(String(snapshot)))) !== key(backups))) throw new Error(`${snapshot} is not a snapshot folder in ${backups}.`);
  if (isLink(dir) || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !readJson(path.join(dir, 'manifest.json'))) throw new Error(`${dir} is not a snapshot (it holds no manifest.json).`);
  const file = path.join(dir, PIN_FILE);
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...(note ? { note: String(note).slice(0, 300) } : {}) }, null, 1));
  return file;
}
