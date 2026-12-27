// Build identity, receipts and rollback compatibility (Issues and Releases, package A2, 2026-11-19): the release
// controller's side. release.mjs, check-isolated.mjs and check-fast.mjs use it; shared/build-identity.ts holds the same
// formats as zod schemas for the service, and its header says the design in full. In short:
//
//   - The source is frozen before anything is compiled: git's view of the checkout (the index for files that are not
//     changed, the working tree for changed and new ones, nothing git ignores, nothing in EXCLUDED_TOP and no file named
//     like a credential) is written into a staging folder of its own, and the build runs there. Edits to the checkout
//     during the build change neither the build nor its recorded identity.
//   - Two stages of hashing, so nothing refers to itself. The stamp is fixed before compiling, from the frozen source's
//     fingerprint, the toolchain and the build time, and compiled into the page (AOS_BUILD_STAMP, a Vite define) and the
//     shell (app-dist/build-stamp.json). After compiling, every file of the build but the manifest is hashed into the
//     component and artifact hashes; buildId is the hash of the manifest's canonical JSON without its buildId field. The
//     receipt, written outside the build, holds the manifest file's hash and the whole build's (dist's fingerprint as
//     release.mjs has always made it, the manifest included).
//   - Receipts are files with stable ids in the release controller's own folder, <backups>/records/, written once each
//     (a temporary file linked into place: a second write of the same id changes nothing), whether or not the app runs.
//     Prune never touches that folder: it is not a snapshot.
//   - Rollback compatibility is decided here, never by the build being put back: each data/<store>/schema.json says the
//     oldest reader its store needs, and a target build's manifest says what it reads (dataSchemas).
// Nothing here reaches the network, reads a credential or ends a process.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import { distFingerprint, mainCheckout } from './release-prune.mjs';

export const MANIFEST_FILE = 'build-manifest.json';
export const MANIFEST_VERSION = 1;
export const RECEIPT_VERSION = 1;
export const INSTANCE_VERSION = 1;
export const DEFAULT_INSTANCE_LABEL = 'desktop-local';
/** The release controller's own records, beside the snapshots: builds/, receipts/ (installs), checks/. */
export const RECORDS = 'records';
/** The commits listed in a manifest at most; more is said with truncated. */
export const MAX_COMMITS = 200;
export const SHELL_STAMP_FILE = 'build-stamp.json';
/** The content ids of a build's frozen files (A3, shared/build-identity.ts buildSourcesSchema): records/sources/<buildId>.json. */
export const SOURCES_VERSION = 1;
/** A frozen tree with more files than this keeps no content ids (the issues store then cannot confirm an integration by them). */
export const MAX_SOURCE_FILES = 50_000;
/** Where a build says which stored schemas it reads: { "stores": { "<store>": <reader version> } } in the source. */
export const DATA_SCHEMAS_FILE = path.join('shared', 'data-schemas.json');
export const INSTALL_STAGES = ['artifact-produced', 'install-delivered', 'restart-attempted', 'health-observed', 'identity-confirmed', 'failed', 'rolled-back'];

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const posix = (rel) => rel.replace(/\\/g, '/');
const byCodeUnit = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * JSON with every object's keys in code-unit order and no white space; undefined members are left out as JSON.stringify
 * leaves them. The same function is in shared/build-identity.ts (canonicalJson), and a test holds the two to one answer.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('canonical JSON has no value for a number that is not finite');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined || typeof v === 'function' ? 'null' : canonicalJson(v))).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined && typeof value[k] !== 'function').sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** A manifest's buildId: the hash of its canonical JSON without the buildId field. */
export function buildIdOf(manifest) {
  const rest = { ...manifest };
  delete rest.buildId;
  return sha256(canonicalJson(rest));
}
/** The stamp, fixed before anything is compiled. */
export const stampOf = ({ fingerprint, toolchain, builtAt }) => sha256(canonicalJson({ v: 1, fingerprint, toolchain, builtAt }));
/** One hash for a set of files: their relative paths and contents' hashes, in code-unit order. */
export const fingerprintOf = (files) => sha256(Object.entries(files).sort(byCodeUnit).map(([k, v]) => `${k}=${v}`).join('\n'));

/** Every file under dir, by its contents' hash; links are never followed. skip(rel, entry) leaves an entry (and what is under it) out. */
export function treeFiles(dir, skip = () => false) {
  const files = {};
  let bytes = 0;
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name), rel = posix(path.relative(dir, full));
      if (e.isSymbolicLink() || skip(rel, e)) continue;
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) { const buf = fs.readFileSync(full); files[rel] = sha256(buf); bytes += buf.length; }
    }
  };
  walk(dir);
  return { files, bytes };
}
/** A tree's hash, file count and size. A folder that is not there is the empty tree. */
export function treeHash(dir, skip) {
  const t = treeFiles(dir, skip);
  return { hash: fingerprintOf(t.files), files: Object.keys(t.files).length, bytes: t.bytes };
}

// ---------------------------------------------------------------- the frozen source

/** Never part of a build's source: the app's data, QA, what builds and installs make, git's own folder, tool folders. */
export const EXCLUDED_TOP = new Set(['data', 'qa', 'node_modules', 'dist', 'app-dist', 'app-stage', 'app-stage-v2', 'app-stage-share', 'release', '.git', '.claude', '.vite', 'graphify-out', '.base-ast']);
/** Names that look like credentials (release.mjs's list, and .env files): never copied, never hashed. */
export const CREDENTIAL = /^(auth\.json|\.credentials\.json|credentials(\..+)?|.*\.(pem|key|pfx|p12)|id_(rsa|ed25519|ecdsa)(\.pub)?|\.npmrc|\.netrc|_netrc|\.git-credentials|\.env(\..+)?)$/i;
/** Whether a path (relative to the checkout) is left out of the source. A git entry ending in "/" is a folder of its own (a nested repository). */
export function excludedSource(rel) {
  const p = posix(rel);
  if (!p || p.endsWith('/')) return true;
  const parts = p.split('/');
  if (EXCLUDED_TOP.has(parts[0].toLowerCase())) return true;
  if (parts[0].toLowerCase() === 'native' && parts.some((x) => x.toLowerCase() === 'target')) return true;
  if (parts.some((x) => x.toLowerCase() === 'node_modules' || x.toLowerCase() === '.git')) return true;
  return CREDENTIAL.test(parts[parts.length - 1]);
}

const gitEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
// The checkout's own settings decide what counts as changed (core.autocrlf among them: a file whose line endings git
// converts is not changed). Only writing and reading blobs uses core.autocrlf=false, so the frozen tree holds each
// unchanged file as git stores it, as check-isolated.mjs's copy does.
const git = (repo, args, opts = {}) => execFileSync('git', ['-C', repo, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], maxBuffer: 512 * 1024 * 1024, timeout: 120_000, windowsHide: true, env: gitEnv(), ...opts });
const same = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
/** Whether repo is the top of a git checkout of its own (not a folder that happens to sit inside another repository). */
export function isRepoTop(repo) {
  try { const top = git(repo, ['rev-parse', '--path-format=absolute', '--show-toplevel']).trim(); return !!top && same(fs.realpathSync.native(top), fs.realpathSync.native(repo)); } catch { return false; }
}
const headOf = (repo) => { try { return git(repo, ['rev-parse', '--verify', '-q', 'HEAD']).trim() || undefined; } catch { return undefined; } };
/** The changes git status reports, without what the source leaves out: [{ xy, path }]. */
function relevantStatus(repo) {
  const out = git(repo, ['status', '--porcelain=v1', '-uall', '--no-renames', '-z']).split('\0').filter(Boolean);
  return out.map((line) => ({ xy: line.slice(0, 2), path: line.slice(3) })).filter((e) => !excludedSource(e.path));
}

/**
 * git's view of the checkout, as the build and the checks take it: each tracked file that is not changed comes from the
 * index (written as git stores it), each changed or new one from the working tree; deleted ones, links, submodules,
 * conflicted entries and everything excludedSource names are left out. { fromIndex: [[rel, blob]], fromTree: [rel] }.
 */
export function gitViewEntries(repo) {
  const list = (args) => git(repo, args).split('\0').filter(Boolean);
  const modified = new Set(list(['ls-files', '-m', '-z'])), deleted = new Set(list(['ls-files', '-d', '-z']));
  const fromIndex = [], fromTree = [];
  for (const entry of list(['ls-files', '-s', '-z'])) {
    const tab = entry.indexOf('\t'), [mode, blob, stage] = entry.slice(0, tab).split(' '), rel = entry.slice(tab + 1);
    if (stage !== '0' || (mode !== '100644' && mode !== '100755') || excludedSource(rel) || deleted.has(rel) || rel.includes('\n')) continue;
    if (modified.has(rel)) fromTree.push(rel); else fromIndex.push([rel, blob]);
  }
  for (const rel of list(['ls-files', '-o', '--exclude-standard', '-z'])) if (!excludedSource(rel) && !rel.includes('\n')) fromTree.push(rel);
  return { fromIndex, fromTree };
}

/** A working-tree file's bytes, or undefined when it is not a plain file (gone, a link, a folder). */
function treeBytes(repo, rel) {
  try { const st = fs.lstatSync(path.join(repo, rel)); return st.isFile() ? fs.readFileSync(path.join(repo, rel)) : undefined; } catch { return undefined; }
}

/** Index blobs' contents, as checkout-index writes them with the same settings (filters applied), by path. */
function indexContents(repo, entries) {
  if (!entries.length) return new Map();
  const raw = execFileSync('git', ['-C', repo, '-c', 'core.autocrlf=false', 'cat-file', '--batch', '--filters'], { input: entries.map(([rel, blob]) => `${blob} ${rel}\n`).join(''), stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 1024 * 1024 * 1024, timeout: 120_000, windowsHide: true, env: gitEnv() });
  const out = new Map();
  let at = 0;
  for (const [rel] of entries) {
    const eol = raw.indexOf(10, at), header = raw.subarray(at, eol).toString('utf8').split(' ');
    if (header[1] !== 'blob') throw new Error(`git did not give ${rel} back as a file (${header.join(' ')})`);
    const size = Number(header[2]);
    out.set(posix(rel), raw.subarray(eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  return out;
}

/** The checkout's source fingerprint without writing anything: the same answer freezeSource gives for the same state. */
export function sourceFingerprint(repo) {
  if (!isRepoTop(repo)) {
    const t = treeFiles(repo, (rel) => excludedSource(rel));
    return { capture: 'tree', fingerprint: fingerprintOf(t.files), files: Object.keys(t.files).length, commit: undefined, clean: false, untracked: 0 };
  }
  const commit = headOf(repo), status = relevantStatus(repo), { fromIndex, fromTree } = gitViewEntries(repo), files = {};
  for (const [rel, buf] of indexContents(repo, fromIndex)) files[rel] = sha256(buf);
  for (const rel of fromTree) { const buf = treeBytes(repo, rel); if (buf) files[posix(rel)] = sha256(buf); }
  return { capture: 'git', fingerprint: fingerprintOf(files), files: Object.keys(files).length, commit, clean: !!commit && !status.length, untracked: status.filter((e) => e.xy === '??').length };
}

/**
 * Writes git's view of repo into `into` (which must not exist yet) and returns what was frozen: { capture, commit, clean,
 * fingerprint, files, untracked, list }. The fingerprint is of the files as written, read back, so it is exactly the tree
 * a build there compiles. HEAD moving while it runs refuses it. A folder that is no git checkout of its own is copied
 * whole, without what excludedSource names (capture "tree", never clean).
 */
export function freezeSource({ repo, into }) {
  if (fs.existsSync(into)) throw new Error(`${into} exists`);
  fs.mkdirSync(into, { recursive: true });
  const put = (rel, buf) => { const to = path.join(into, rel); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, buf); };
  if (!isRepoTop(repo)) {
    const t = treeFiles(repo, (rel) => excludedSource(rel));
    for (const rel of Object.keys(t.files)) put(rel, fs.readFileSync(path.join(repo, rel)));
  } else {
    const commit = headOf(repo), before = relevantStatus(repo), { fromIndex, fromTree } = gitViewEntries(repo);
    if (fromIndex.length) git(repo, ['-c', 'core.autocrlf=false', 'checkout-index', '-f', '-z', '--stdin', `--prefix=${posix(into)}/`], { input: fromIndex.map(([rel]) => rel).join('\0') });
    for (const rel of fromTree) { const buf = treeBytes(repo, rel); if (buf) put(rel, buf); }
    const after = relevantStatus(repo);
    if (headOf(repo) !== commit) throw new Error('HEAD moved while the source was being frozen; nothing was built. Try again.');
    const t = treeFiles(into, (rel) => excludedSource(rel));
    return { capture: 'git', commit, clean: !!commit && !before.length && !after.length, fingerprint: fingerprintOf(t.files), files: Object.keys(t.files).length, untracked: before.filter((e) => e.xy === '??').length, list: t.files };
  }
  const t = treeFiles(into, (rel) => excludedSource(rel));
  return { capture: 'tree', commit: undefined, clean: false, fingerprint: fingerprintOf(t.files), files: Object.keys(t.files).length, untracked: 0, list: t.files };
}

/**
 * The same text with every bare LF as CRLF, which is what a checkout that converts line endings (core.autocrlf) holds for
 * a text file git stores with LF; undefined for a file git would take as binary (a NUL in its first 8000 bytes) or when
 * nothing changes. Derived from bytes alone (A3).
 */
export function crlfVariant(buf) {
  if (buf.subarray(0, 8000).includes(0)) return undefined;
  const parts = [];
  let from = 0, changed = false;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 10 || (i > 0 && buf[i - 1] === 13)) continue;
    parts.push(buf.subarray(from, i), Buffer.from([13]));
    from = i;
    changed = true;
  }
  if (!changed) return undefined;
  parts.push(buf.subarray(from));
  return Buffer.concat(parts);
}

/**
 * The content ids of a frozen tree's files (A3), read from the frozen folder itself as soon as it is frozen: { files, eol }
 * where files is the freeze's own list (path to the SHA-256 of its bytes) and eol the SHA-256 of each text file's CRLF
 * form where it differs. A file whose bytes are not the ones the freeze hashed (it cannot happen before the build runs)
 * gets no eol entry. undefined for a tree of more than MAX_SOURCE_FILES files.
 */
export function sourcesOf(dir, list) {
  const names = Object.keys(list ?? {});
  if (!names.length || names.length > MAX_SOURCE_FILES) return undefined;
  const eol = {};
  for (const rel of names) {
    let buf;
    try { buf = fs.readFileSync(path.join(dir, rel)); } catch { continue; }
    if (sha256(buf) !== list[rel]) continue;
    const variant = crlfVariant(buf);
    if (variant) eol[rel] = sha256(variant);
  }
  return { files: { ...list }, eol };
}

/** Node, npm, the lockfile's hash, the platform: what the build's output also depends on. */
export function toolchainOf(tree) {
  let npm;
  try { npm = execSync('npm --version', { encoding: 'utf8', timeout: 30_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: 'false' } }).trim().split(/\s+/)[0]; } catch { npm = undefined; }
  const lock = path.join(tree, 'package-lock.json');
  return { node: process.version, ...(npm && /^[\w.+-]{1,40}$/.test(npm) ? { npm } : {}), ...(fs.existsSync(lock) ? { lockfile: sha256(fs.readFileSync(lock)) } : {}), platform: process.platform, arch: process.arch };
}

/** The repository as host/owner/name from its origin, with no user name, token or scheme; undefined when there is none. */
export function repositoryOf(repo) {
  let url;
  try { url = git(repo, ['remote', 'get-url', 'origin']).trim(); } catch { return undefined; }
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url);
  return m ? `${m[1].toLowerCase()}/${m[2]}/${m[3]}` : undefined;
}

/** Issue keys in commit messages are candidates only (the issues store knows its own prefix); these words are never keys. */
const NOT_ISSUE = new Set(['UTF', 'SHA', 'ISO', 'RFC', 'CVE', 'AES', 'RSA', 'TLS', 'SSL', 'MD', 'HTTP', 'IPV', 'GPT', 'WCAG', 'ECMA', 'ES', 'X']);
const ISSUE_KEY = /\b([A-Z][A-Z0-9]{0,9})-([1-9][0-9]{0,6})\b/g;
/** What a commit's message says: the commit it reverts ("This reverts commit <sha>."), and issue keys like AOS-142. */
export function parseCommitMessage(message) {
  const reverts = /This reverts commit ([0-9a-f]{7,64})/i.exec(message)?.[1];
  const issues = [...new Set([...String(message).matchAll(ISSUE_KEY)].filter((m) => m[1].length >= 2 && !NOT_ISSUE.has(m[1])).map((m) => `${m[1]}-${m[2]}`))].slice(0, 20);
  return { ...(reverts ? { reverts: reverts.toLowerCase() } : {}), issues };
}

/**
 * The commits in to's ancestry since from (the previous build's commit), newest first, at most max. Without from, or when
 * from is not a commit this repository knows, the newest max of to's ancestry, said with fromMissing.
 */
export function commitsSince(repo, { from, to, max = MAX_COMMITS } = {}) {
  if (!to) return { list: [], truncated: false };
  const read = (range) => git(repo, ['log', `--max-count=${max + 1}`, '--format=%H%x00%B%x1e', ...range]);
  let out, fromMissing = false;
  try { out = read(from ? [`${from}..${to}`] : [to]); } catch { if (!from) return { to, list: [], truncated: false, unreadable: true }; fromMissing = true; try { out = read([to]); } catch { return { to, list: [], truncated: false, unreadable: true }; } }
  const entries = out.split('\x1e').map((s) => s.replace(/^\s+/, '')).filter(Boolean).map((e) => { const i = e.indexOf('\0'); return { sha: e.slice(0, i).trim(), message: e.slice(i + 1) }; }).filter((e) => /^[0-9a-f]{40,64}$/.test(e.sha));
  return { ...(from && !fromMissing ? { from } : {}), ...(fromMissing ? { fromMissing: true } : {}), to, list: entries.slice(0, max).map((e) => ({ sha: e.sha, ...parseCommitMessage(e.message) })), truncated: entries.length > max };
}

/** The gateway's code as server/mcp-gateway/status.ts codeStamp hashes its own folder: the same answer for the same source. */
export function gatewayCodeStamp(dir) {
  try {
    const hash = crypto.createHash('sha256');
    for (const name of fs.readdirSync(dir).filter((n) => /\.(ts|js|json)$/.test(n) && !/\.d\.ts$/.test(n)).sort()) hash.update(name).update('\0').update(fs.readFileSync(path.join(dir, name))).update('\0');
    return hash.digest('hex').slice(0, 16);
  } catch { return undefined; }
}

/** What a build's source says it reads (shared/data-schemas.json "stores"), as the manifest's dataSchemas. */
export function dataSchemasOf(tree) {
  try {
    const stores = JSON.parse(fs.readFileSync(path.join(tree, DATA_SCHEMAS_FILE), 'utf8').replace(/^\uFEFF/, '')).stores ?? {};
    return Object.fromEntries(Object.entries(stores).filter(([store, n]) => /^[a-z][a-z0-9-]{0,39}$/.test(store) && Number.isInteger(n) && n >= 1).map(([store, n]) => [store, { reads: n }]));
  } catch { return {}; }
}

// ---------------------------------------------------------------- the manifest

/** A manifest read from a file: { manifest } when it parses, says it is version 1 and its buildId is its own; else { problem }. */
export function readManifest(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { return { problem: error.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
  let m;
  try { m = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return { problem: 'invalid' }; }
  if (!m || typeof m !== 'object' || typeof m.buildId !== 'string' || typeof m.stamp !== 'string') return { problem: 'invalid' };
  if (m.manifestVersion !== MANIFEST_VERSION) return { problem: Number(m.manifestVersion) > MANIFEST_VERSION ? 'newer' : 'invalid' };
  if (buildIdOf(m) !== m.buildId) return { problem: 'invalid' };
  return { manifest: m, sha256: sha256(text) };
}
/** The manifest of the build in a dist folder, or undefined. */
export const distManifest = (dist) => readManifest(path.join(dist, MANIFEST_FILE)).manifest;

/** The installer electron-builder made in a release folder, or undefined. */
export const setupIn = (dir, channel = 'v1') => {
  const re = channel === 'v2' ? /^Lattice-Aspect-Setup-.*\.exe$/i : /^Agentic-OS-Setup-.*\.exe$/i;
  try { return fs.readdirSync(dir).find((n) => re.test(n)); } catch { return undefined; }
};

/**
 * Prepares a build: the source frozen into <backups>/staging/<attempt>, node_modules linked in (the checkout's, or its
 * main checkout's), and the stamp fixed. Returns { dir, frozen, builtAt, toolchain, stamp, env }: run the build command in
 * dir with env, then finishBuild. On any error the staging folder is removed and the error thrown.
 */
export function stageBuild({ repo, backups, attemptId, now = new Date() }) {
  const dir = path.join(backups, 'staging', attemptId);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  try {
    const frozen = freezeSource({ repo, into: dir });
    // the frozen files' content ids, taken now, before the build can write anything in the staging folder (A3)
    const sources = sourcesOf(dir, frozen.list);
    const modules =[repo, mainCheckout(repo)].map((r) => path.join(r, 'node_modules')).find((m) => { try { return fs.statSync(m).isDirectory(); } catch { return false; } });
    if (modules) fs.symlinkSync(fs.realpathSync.native(modules), path.join(dir, 'node_modules'), 'junction');
    const builtAt = now.toISOString(), toolchain = toolchainOf(dir);
    const stamp = stampOf({ fingerprint: frozen.fingerprint, toolchain, builtAt });
    // the gateway runs from the checkout's own files (never from a build), so its code is recorded as it is there now:
    // what a gateway started from this checkout would load. Recorded, never verified (verified: false).
    const gatewayStamp = gatewayCodeStamp(path.join(repo, 'server', 'mcp-gateway'));
    const cargoTarget = process.env.CARGO_TARGET_DIR || (process.platform === 'win32' ? 'C:\\Temp\\aos-cargo-target' : path.join(path.dirname(dir), 'cargo-target'));
    return { dir, frozen, sources, builtAt, toolchain, stamp, gatewayStamp, env: {
      ...process.env, AOS_BUILD_STAMP: stamp, AOS_BUILD_TIME: builtAt, CARGO_TARGET_DIR: cargoTarget,
      // The detached build has no .git. Strict broker staging verifies this checkout and the frozen bytes.
      AOS_FROZEN_SOURCE_REPO: frozen.commit ? path.resolve(repo) : '',
      AOS_FROZEN_SOURCE_HEAD: frozen.commit ?? '',
      AOS_FROZEN_SOURCE_HASH: frozen.fingerprint,
    } };
  } catch (error) {
    removeStaging(dir);
    throw error;
  }
}

/**
 * Removes a staging folder: its node_modules link first, as a link only (rmdir, then unlink), and nothing else when that
 * fails, so nothing is ever deleted through it. Returns whether the folder is gone.
 */
export function removeStaging(dir) {
  const link = path.join(dir, 'node_modules');
  if (fs.lstatSync(link, { throwIfNoEntry: false })) {
    try { fs.rmdirSync(link); } catch { try { fs.unlinkSync(link); } catch { /* checked below */ } }
    if (fs.lstatSync(link, { throwIfNoEntry: false })) return false;
  }
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* checked below */ }
  return !fs.existsSync(dir);
}

/**
 * After the build command: the component and artifact hashes over every file but the manifest, the commits since the
 * previous build, then the manifest itself written into the build's dist. Returns { manifest, manifestSha256,
 * artifactSha256 }. shell: the build made the desktop shell too (app-stage and the installer).
 */
export function finishBuild(stage, { repo, shell = false, channel = 'v1', previousBuild, project } = {}) {
  const dist = path.join(stage.dir, 'dist');
  if (!fs.statSync(dist, { throwIfNoEntry: false })?.isDirectory()) throw new Error('the build made no dist folder');
  fs.rmSync(path.join(dist, MANIFEST_FILE), { force: true });
  const part = (t) => ({ hash: t.hash, files: t.files, bytes: t.bytes });
  const page = treeHash(path.join(dist, 'client'));
  const service = treeHash(dist, (rel) => rel === 'client' || rel === MANIFEST_FILE);
  const whole = treeHash(dist, (rel) => rel === MANIFEST_FILE);
  const stageFolder = channel === 'v2' ? 'app-stage-v2' : 'app-stage';
  const releaseRel = channel === 'v2' ? 'release/v2' : 'release';
  const releaseDir = channel === 'v2' ? path.join(stage.dir, 'release', 'v2') : path.join(stage.dir, 'release');
  const shellTree = shell && fs.existsSync(path.join(stage.dir, stageFolder)) ? treeHash(path.join(stage.dir, stageFolder)) : undefined;
  const setup = shell ? setupIn(releaseDir, channel) : undefined;
  const setupFile = setup && path.join(releaseDir, setup);
  const codeStamp = stage.gatewayStamp;
  const name = (() => { try { return JSON.parse(fs.readFileSync(path.join(stage.dir, 'package.json'), 'utf8')).name; } catch { return undefined; } })();
  const repository = repositoryOf(repo);
  const body = {
    manifestVersion: MANIFEST_VERSION,
    project: project ?? (typeof name === 'string' && name ? name.slice(0, 80) : 'agentic-os'),
    ...(repository ? { repository } : {}),
    stamp: stage.stamp,
    builtAt: stage.builtAt,
    source: { ...(stage.frozen.commit ? { commit: stage.frozen.commit } : {}), clean: stage.frozen.clean, fingerprint: stage.frozen.fingerprint, files: stage.frozen.files, untracked: stage.frozen.untracked, capture: stage.frozen.capture },
    toolchain: stage.toolchain,
    components: { service: part(service), page: part(page), ...(shellTree ? { shell: part(shellTree) } : {}), gateway: { ...(codeStamp ? { codeStamp } : {}), verified: false } },
    artifacts: [{ name: 'dist', sha256: whole.hash, bytes: whole.bytes }, ...(setupFile ? [{ name: `${releaseRel}/${setup}`, sha256: sha256(fs.readFileSync(setupFile)), bytes: fs.statSync(setupFile).size }] : [])],
    commits: commitsSince(repo, { from: previousBuild?.commit, to: stage.frozen.commit }),
    ...(previousBuild && (previousBuild.buildId || previousBuild.commit) ? { previousBuild: { ...(previousBuild.buildId ? { buildId: previousBuild.buildId } : {}), ...(previousBuild.commit ? { commit: previousBuild.commit } : {}) } } : {}),
    dataSchemas: dataSchemasOf(stage.dir),
  };
  const manifest = { manifestVersion: body.manifestVersion, buildId: buildIdOf(body), ...body };
  const text = `${JSON.stringify(manifest, null, 1)}\n`;
  fs.writeFileSync(path.join(dist, MANIFEST_FILE), text);
  return { manifest, manifestSha256: sha256(text), artifactSha256: distFingerprint(dist) };
}

/** Rename, or copy then remove when the folders are on different volumes. */
function move(from, to) {
  try { fs.renameSync(from, to); } catch (error) { if (error.code !== 'EXDEV') throw error; fs.cpSync(from, to, { recursive: true }); fs.rmSync(from, { recursive: true, force: true }); }
}
/**
 * Puts a finished build in place: the checkout's dist replaced whole by the staged one (the old one is already in the
 * snapshot), and with the shell its app-dist and release folders too. Returns the fingerprint of dist as it now is.
 */
export function deliverBuild(stage, repo, { shell = false, channel = 'v1' } = {}) {
  const releaseTarget = channel === 'v2' ? path.join('release', 'v2') : 'release';
  const names = ['dist', ...(shell ? ['app-dist', releaseTarget] : [])];
  for (const name of names) {
    const from = path.join(stage.dir, name), to = path.join(repo, name);
    if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.rmSync(to, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    move(from, to);
  }
  return { artifactSha256: distFingerprint(path.join(repo, 'dist')) };
}

/** The build a checkout's dist holds now, for the next build's previousBuild: its manifest, else the newest recorded build. */
export function previousBuildOf(repo, backups) {
  const m = distManifest(path.join(repo, 'dist'));
  if (m) return { buildId: m.buildId, ...(m.source?.commit ? { commit: m.source.commit } : {}) };
  const newest = listRecordedBuilds(backups)[0];
  return newest ? { buildId: newest.buildId, ...(newest.source?.commit ? { commit: newest.source.commit } : {}) } : undefined;
}

// ---------------------------------------------------------------- records and receipts

export const recordsDir = (backups) => path.join(backups, RECORDS);

/**
 * Writes text to file once: written whole and flushed under another name, then linked into place, so a reader sees all of
 * it or nothing, and a file already there is never replaced. Returns false when the file was there already.
 */
export function writeOnce(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try {
    try { fs.linkSync(tmp, file); return true; }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      // a volume without hard links: renamed into place only while nothing is there
      if (fs.existsSync(file)) return false;
      fs.renameSync(tmp, file);
      return true;
    }
  } finally { fs.rmSync(tmp, { force: true }); }
}

/**
 * Records a finished build's manifest in records/builds/<buildId>.json, once. The same build again changes nothing; a
 * different manifest under the same id is refused (it cannot happen unless a file was edited by hand): a completed build's
 * record is never rewritten.
 */
export function recordBuild(backups, manifest) {
  const file = path.join(recordsDir(backups), 'builds', `${manifest.buildId}.json`);
  if (writeOnce(file, `${JSON.stringify(manifest, null, 1)}\n`)) return file;
  let kept;
  try { kept = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { kept = undefined; }
  if (!kept || canonicalJson(kept) !== canonicalJson(manifest)) throw new Error(`a different record of build ${manifest.buildId} is already kept in ${file}; it is never rewritten`);
  return file;
}

/**
 * Records a finished build's source content ids (A3) in records/sources/<buildId>.json, once, beside its record: what
 * stageBuild took from the frozen tree. Written only when their fingerprint is the manifest's source fingerprint (so a
 * reader can check the file against the build id alone); the same file again changes nothing. Returns the file, or
 * undefined when there is nothing to record (a tree too big, or one whose list does not match).
 */
export function recordBuildSources(backups, manifest, sources) {
  if (!sources?.files || fingerprintOf(sources.files) !== manifest?.source?.fingerprint) return undefined;
  const file = path.join(recordsDir(backups), 'sources', `${manifest.buildId}.json`);
  const body = { sourcesVersion: SOURCES_VERSION, buildId: manifest.buildId, fingerprint: manifest.source.fingerprint, files: sources.files, ...(sources.eol && Object.keys(sources.eol).length ? { eol: sources.eol } : {}) };
  writeOnce(file, `${JSON.stringify(body)}\n`);
  return file;
}

/** The recorded builds, newest first by build time (at most limit; unreadable or invalid ones left out). */
export function listRecordedBuilds(backups, limit = 50) {
  const dir = path.join(recordsDir(backups), 'builds');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^[0-9a-f]{64}\.json$/.test(n)); } catch { return []; }
  return names.slice(-2000).map((n) => readManifest(path.join(dir, n)).manifest).filter(Boolean).sort((a, b) => String(b.builtAt).localeCompare(String(a.builtAt))).slice(0, limit);
}

/** A new attempt's id: when it began, and a few random characters. */
export const newAttemptId = (now = new Date()) => `${now.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')}-${crypto.randomBytes(3).toString('hex')}`;

/**
 * The receipts of one install, rollback or restore attempt, in <backups>/records/receipts/. Each stage's receipt has a
 * stable id, ir-<attempt>-<nn>-<stage> (nn counts the attempt's receipts, so a stage that comes twice, as a restart after
 * a rollback does, has two). A receipt that cannot be written is said through warn and never stops the attempt.
 */
export function installReceipts({ backups, attemptId = newAttemptId(), instance, via, warn = () => undefined }) {
  let seq = 0;
  const written = [];
  return {
    attemptId,
    written,
    write(stage, fields = {}) {
      seq += 1;
      const id = `ir-${attemptId}-${String(seq).padStart(2, '0')}-${stage}`;
      const receipt = { receiptVersion: RECEIPT_VERSION, kind: 'install', id, attemptId, seq, stage, via, at: new Date().toISOString(), ...(instance ? { instance } : {}), ...fields };
      try { writeOnce(path.join(recordsDir(backups), 'receipts', `${id}.json`), `${JSON.stringify(receipt, null, 1)}\n`); written.push(receipt); return receipt; }
      catch (error) { warn(`The receipt ${id} could not be written (${error.message}); the attempt goes on without it.`); return undefined; }
    },
  };
}

/** A check's receipt in <backups>/records/checks/. Never throws: a check's result never depends on its receipt. */
export function writeCheckReceipt(backups, fields) {
  try {
    const id = `cr-${fields.collector}-${newAttemptId(new Date(fields.startedAt ?? Date.now()))}`;
    const receipt = { receiptVersion: RECEIPT_VERSION, kind: 'check', id, ...fields };
    writeOnce(path.join(recordsDir(backups), 'checks', `${id}.json`), `${JSON.stringify(receipt, null, 1)}\n`);
    return { id, receipt };
  } catch (error) { return { error: error.message }; }
}

/** The lines of a check's output kept in its receipt: the last few, each cut short, never more than a few kilobytes. */
export function boundedSummary(text, { lines = 30, width = 300 } = {}) {
  // eslint-disable-next-line no-control-regex
  const plain = String(text ?? '').replace(/\u001b\[[0-9;]*m/g, '');
  return plain.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean).slice(-lines).map((l) => (l.length > width ? `${l.slice(0, width - 1)}…` : l));
}

// ---------------------------------------------------------------- the instance and the data's schemas

/**
 * This data folder's instance: data/instance.json { version, id, label, createdAt }, made once (linked into place, so two
 * makers at once end with one) when it is missing and create is set. One that is there but unreadable is never replaced.
 */
export function ensureInstance(dataDir, { create = true } = {}) {
  const file = path.join(dataDir, 'instance.json');
  const read = () => {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (v && v.version === INSTANCE_VERSION && typeof v.id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(v.id) && typeof v.label === 'string' && v.label.trim() && v.label.length <= 60) return { id: v.id, label: v.label.trim() };
    } catch { /* missing or unreadable */ }
    return undefined;
  };
  const found = read();
  if (found || !create || fs.existsSync(file) || !fs.statSync(dataDir, { throwIfNoEntry: false })?.isDirectory()) return found;
  try { writeOnce(file, `${JSON.stringify({ version: INSTANCE_VERSION, id: crypto.randomUUID(), label: DEFAULT_INSTANCE_LABEL, createdAt: new Date().toISOString() }, null, 1)}\n`); } catch { return undefined; }
  return read();
}

const whole = (n) => Number.isInteger(n) && n >= 1 && n <= 1_000_000;
/** Each data/<store>/schema.json: { store, version, minReader, ignoredByOlder }, or { store, problem } when it cannot be read as one. */
export function readSchemaStates(dataDir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dataDir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    const file = path.join(dataDir, e.name, 'schema.json');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
    let v;
    try { v = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (error) { out.push({ store: e.name, problem: `it cannot be read (${error.code ?? 'not JSON'})` }); continue; }
    if (!v || typeof v !== 'object' || v.store !== e.name || !whole(v.version) || !whole(v.minReader) || v.minReader > v.version || typeof v.ignoredByOlder !== 'boolean') { out.push({ store: e.name, problem: 'it is not { store, version, minReader, ignoredByOlder } for this store' }); continue; }
    let sqliteOnlyFeatures;
    if (Array.isArray(v.sqliteOnlyFeatures)) {
      const cleaned = [...new Set(v.sqliteOnlyFeatures.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()))];
      if (cleaned.length > 0) sqliteOnlyFeatures = cleaned;
    }
    out.push({
      store: e.name,
      version: v.version,
      minReader: v.minReader,
      ignoredByOlder: v.ignoredByOlder,
      ...(sqliteOnlyFeatures ? { sqliteOnlyFeatures } : {}),
    });
  }
  return out;
}

/**
 * Whether a build can be put back over this data (the controller decides; the target is never trusted to): a store the
 * target's manifest names must be read at least at its minReader; a store it does not name, or any store when the target
 * has no manifest, is compatible only when the store says an older build may ignore it. A schema file that cannot be read
 * is a refusal. { ok, problems, fine }, each in plain words.
 */
export function rollbackCompat(states, target) {
  const reads = target?.dataSchemas && typeof target.dataSchemas === 'object' ? target.dataSchemas : {};
  const problems = [], fine = [];
  for (const s of states) {
    if (s.problem) { problems.push(`data/${s.store}/schema.json: ${s.problem}, so whether the target build can read that store is not known.`); continue; }
    const featuresNote = Array.isArray(s.sqliteOnlyFeatures) && s.sqliteOnlyFeatures.length > 0
      ? ` (SQLite-only features: ${s.sqliteOnlyFeatures.join(', ')})`
      : '';
    const named = Object.prototype.hasOwnProperty.call(reads, s.store) ? reads[s.store] : undefined;
    if (named) {
      if (Number.isInteger(named.reads) && named.reads >= s.minReader) fine.push(`${s.store}: version ${s.version}, which needs a reader of ${s.minReader} or later; the target reads ${named.reads}.`);
      else problems.push(`${s.store} is at version ${s.version} and needs a reader of ${s.minReader} or later${featuresNote}; the target build reads ${Number.isInteger(named.reads) ? named.reads : 'an unknown version'}.`);
    } else if (s.ignoredByOlder) fine.push(`${s.store}: the target build does not read it, and the store allows a build that leaves it alone.`);
    else problems.push(`${s.store} (version ${s.version}) needs a build that reads it (reader ${s.minReader} or later)${featuresNote}; the target build ${target ? 'does not name it' : 'has no build manifest'}, and the store does not allow a build that ignores it.`);
  }
  return { ok: !problems.length, problems, fine };
}

/**
 * A check's source, for its receipt: sourceFingerprint of the checkout, never throwing. after: the same taken when the
 * check ended; a checkout that changed meanwhile gets no fingerprint (it ran on no one tree), only the problem said.
 */
export function checkSource(repo, before, after) {
  if (!before) return { clean: false, problem: 'the source could not be read when the check began' };
  const base = { ...(before.commit ? { commit: before.commit } : {}), clean: before.clean, capture: before.capture };
  if (after && (after.fingerprint !== before.fingerprint || after.commit !== before.commit)) return { ...base, clean: false, problem: 'the checkout changed while the check ran, so no one tree was checked' };
  return { ...base, fingerprint: before.fingerprint, files: before.files };
}
/** sourceFingerprint that answers undefined in place of throwing. */
export const trySourceFingerprint = (repo) => { try { return sourceFingerprint(repo); } catch { return undefined; } };
