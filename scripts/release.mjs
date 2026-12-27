#!/usr/bin/env node
// Agentic OS upgrade and rollback procedure (2026-10-10). Read docs/UPGRADE-ROLLBACK.md first.
//
//   node scripts/release.mjs status
//   node scripts/release.mjs snapshot --label <name> [--source-only]
//   node scripts/release.mjs install [--shell] [--restart] [--lease-wait 30]
//   node scripts/release.mjs rollback --to <snapshot folder> [--downgrade-data [--accept-standard <session id,...>]] [--dry-run]
//   node scripts/release.mjs restore --from <restore point folder>
//   node scripts/release.mjs prune [--keep 10] [--pin <snapshot,snapshot>] [--apply]
//   node scripts/release.mjs pin <snapshot folder or its name> [--note <why>]
//   common: [--repo <app folder>] [--data <data folder>] [--port <service port>] [--backups <folder>] [--no-shell]
//   with --restart: [--app-exe <path>] [--close-with <script>] [--open-with <script>] [--gateway-port 4875]
//                   [--close-wait 90] [--health-wait 120] [--gateway-wait 30] [--build-minutes 20]
//                   [--restart-gateway [--gateway-start <script>] [--gateway-entry <entry file>]]
//
// The installed shell serves this repository's dist/ and keeps its state in data/. Nothing here opens, copies or moves
// Claude or Codex sign-in material (~/.claude, ~/.codex), and data files whose names look like credentials are skipped.
// Every command that replaces a build or touches data refuses while Agentic OS runs or while managed work is unresolved.
// install holds the machine-wide exclusive lease from before its checks until it has finished (upgrade plan 1.1,
// scripts/job-lease.mjs): a build never runs beside a full check or another install. It waits its turn for
// --lease-wait minutes (30), saying who holds the lease.
//
// install --restart (upgrade plan 1.5) is the one exception to "refuses while Agentic OS runs": it closes the app
// itself, installs, opens it again and waits for it, and puts the last good build back by itself when the new one does
// not come up. Its steps are in installAndRestart below; the parts that touch the running app are in release-restart.mjs.
//
// prune (upgrade plan 1.6) lists which automatic pre-install snapshots it would delete and deletes nothing: that is a dry
// run, and it is what the command does unless --apply is given. --apply deletes them, holding the exclusive lease. What
// is always kept is in release-prune.mjs. pin writes the pin file into a snapshot, which keeps it out of every prune.
//
// Build identity (Issues and Releases A2, 2026-11-19; scripts/build-identity.mjs, shared/build-identity.ts): install
// builds from frozen source in <backups>/staging/<attempt>, never in the checkout, writes dist/build-manifest.json with
// the build's exact identity, and puts the staged build in place of dist. install --restart confirms the build only when
// the service it opened proves this data folder's key and reports exactly that build. Each step of an install, a
// rollback and a restore leaves a receipt in <backups>/records/receipts/, and every build's manifest is kept in
// <backups>/records/builds/. rollback refuses, before anything changes, a target that cannot read the data's stores.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { ago, holdForScript } from './job-lease.mjs';
import { beginUpdate, callerDesktopVerdict, checkCallerDesktop, formatUiEvidence, gatewayBackendFile, healthOf, helperCommand, idleProblems, identityVerdict, observeIdentity, portAnswers, runHelper, runLimited, updateMarkerFile, waitForAppUi, waitForGatewayReads, waitForHealth, waitForIdentity, waitForPort, waitUntilDown } from './release-restart.mjs';
import { applyPrune, defaultBackups as v1DefaultBackups, distFingerprint, formatBytes, pinSnapshot, prunePlan } from './release-prune.mjs';
import { provenCookie } from './service-proof.mjs';
import { CREDENTIAL, MANIFEST_FILE, deliverBuild, distManifest, ensureInstance, finishBuild, installReceipts, previousBuildOf, readManifest, readSchemaStates, recordBuild, recordBuildSources, removeStaging, rollbackCompat, stageBuild, treeHash } from './build-identity.mjs';
import { INSTALL_CHANNEL_ENV, MUTATING_RELEASE_COMMANDS, assertSafeReleaseTarget, channelProfile, detectCheckoutInfo, normalizeInstallChannel, resolveInstallChannel, v2ChannelPaths } from './install-channel.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2), command = argv[0];
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback; };
const flag = (name) => argv.includes(`--${name}`);
const rawChannel = opt('channel') ?? argv.find((a) => a.startsWith('--channel='))?.slice('--channel='.length);
const envChannelRaw = process.env[INSTALL_CHANNEL_ENV]?.trim();
if (rawChannel !== undefined && !normalizeInstallChannel(rawChannel)) {
  console.error(`\nRefused: unknown --channel "${rawChannel}" (expected v1 or v2).`);
  process.exit(2);
}
if (envChannelRaw && !normalizeInstallChannel(envChannelRaw)) {
  console.error(`\nRefused: unknown ${INSTALL_CHANNEL_ENV}="${envChannelRaw}" (expected v1 or v2).`);
  process.exit(2);
}
if (rawChannel !== undefined && envChannelRaw && normalizeInstallChannel(rawChannel) !== normalizeInstallChannel(envChannelRaw)) {
  console.error(`\nRefused: conflicting install channel: --channel=${normalizeInstallChannel(rawChannel)} disagrees with ${INSTALL_CHANNEL_ENV}=${normalizeInstallChannel(envChannelRaw)}.`);
  process.exit(2);
}
const invokerRepo = path.resolve(HERE, '..');
const invokerCheckout = detectCheckoutInfo(invokerRepo);
const repo = path.resolve(opt('repo', invokerRepo));
const checkout = detectCheckoutInfo(repo);
const sameRepoAsHere = path.resolve(repo).toLowerCase() === invokerRepo.toLowerCase();
const channelExplicit = rawChannel !== undefined || Boolean(envChannelRaw);
const targetRequiresChannel = checkout.isGit && (checkout.isWorktree || (sameRepoAsHere && checkout.branch !== 'main'));
// I5: Forgetting --channel on a linked worktree or on this checkout's non-main branch refuses mutating commands before resolving v1 paths.
if (!channelExplicit && targetRequiresChannel && MUTATING_RELEASE_COMMANDS.includes(command)) {
  console.error(`\nRefused: this checkout is not the primary main checkout (${checkout.isWorktree ? 'linked worktree' : `branch "${checkout.branch || 'detached HEAD'}"`}). Pass --channel v2 explicitly (or run from the primary main checkout for v1). Nothing was changed.`);
  process.exit(2);
}
const channel = (!channelExplicit && targetRequiresChannel && command === 'status')
  ? 'v2'
  : resolveInstallChannel({ argv, env: process.env });
const profile = channelProfile(channel);
const v2Paths = v2ChannelPaths(process.env);
const channelEnv = { ...process.env, [INSTALL_CHANNEL_ENV]: channel };
const defaultBackups = () => (channel === 'v2' ? v2Paths.backups : v1DefaultBackups());
const data = path.resolve(opt('data', channel === 'v2' ? v2Paths.data : path.join(repo, 'data')));
const port = Number(opt('port', String(profile.defaultPort)));
const backups = path.resolve(opt('backups', defaultBackups()));
const v1Installed = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Agentic OS');
const installed = path.resolve(opt('install-dir', channel === 'v2' ? v2Paths.installDir : v1Installed));
const isPrimaryMain = checkout.isGit && !checkout.isWorktree && checkout.branch === 'main';
const canonicalTarget = !flag('no-shell') && sameRepoAsHere && (channel === 'v2' || isPrimaryMain);
const releaseDirForChannel = () => (channel === 'v2' ? path.join(repo, 'release', 'v2') : path.join(repo, 'release'));
const findSetupIn = (dir) => {
  if (!fs.existsSync(dir)) return undefined;
  const re = channel === 'v2' ? /^Lattice-Aspect-Setup-.*\.exe$/i : /^Agentic-OS-Setup-.*\.exe$/i;
  return fs.readdirSync(dir).find((n) => re.test(n));
};
const guardReleaseTarget = (cmd, extra = {}) => {
  const gw = extra.gatewayPort !== undefined ? extra.gatewayPort : (opt('gateway-port') !== undefined ? Number(opt('gateway-port')) : (channel === 'v2' ? 0 : 4875));
  const exe = extra.appExe !== undefined ? extra.appExe : (opt('app-exe') ? path.resolve(opt('app-exe')) : undefined);
  const fromDir = extra.fromDir !== undefined ? extra.fromDir : (opt('from') ? path.resolve(opt('from')) : undefined);
  const toDir = extra.toDir !== undefined ? extra.toDir : (opt('to') ? path.resolve(opt('to')) : undefined);
  try {
    assertSafeReleaseTarget({
      command: cmd,
      channel,
      channelExplicit,
      shell: Boolean(extra.shell),
      invokerCheckout,
      checkout,
      repoDir: repo,
      installDir: installed,
      installDirExplicit: opt('install-dir') !== undefined,
      port,
      portExplicit: opt('port') !== undefined,
      gatewayPort: gw,
      gatewayPortExplicit: opt('gateway-port') !== undefined,
      dataDir: data,
      backupsDir: backups,
      fromDir,
      toDir,
      appExe: exe,
      setupFileName: extra.setupFileName,
    });
  } catch (error) {
    die(`${error.message}\n${extra.afterBuild ? 'The installer was not run.' : 'Nothing was changed.'}`);
  }
};
// Use the same file-name exclusions for the source, ignored QA helpers and application data.
// A deleted file or a rename can leak through the patch even when there is no file left to copy.
const snapshotNameAllowed = rel => !rel.split(/[\\/]/).some(name => CREDENTIAL.test(name));
// These tracked distribution files are public. The exceptions apply to whole source files only,
// never to a patch (which may contain old content), ignored QA helpers or application data.
const PUBLIC_SOURCE = ['share/update-key.pem', 'services/collab-relay/.env.example'];
function snapshotSource(dest, log, skipped) {
  const git = (...args) => execFileSync('git', ['--literal-pathspecs', '-C', repo, ...args],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let rels;
  try { rels = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean); }
  catch { log.push('source: Git inventory unavailable, only eligible QA helpers can be copied'); return []; }
  try {
    fs.writeFileSync(path.join(dest, 'git-status.txt'), git('status', '--porcelain=v1', '-uall'));
    const diff = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv'];
    const changes = git(...diff, '--name-only', '-z', 'HEAD').split('\0').filter(rel => rel && snapshotNameAllowed(rel));
    // Never call diff with an empty list. Batch literal paths under the Windows command-line limit.
    const patches = [];
    for (let at = 0; at < changes.length;) {
      const batch = [];
      let length = 0;
      do {
        const file = changes[at++];
        batch.push(file); length += file.length + 3;
      } while (at < changes.length && length + changes[at].length < 20000);
      patches.push(git(...diff, '--binary', 'HEAD', '--', ...batch));
    }
    fs.writeFileSync(path.join(dest, 'git-diff-head.patch'), patches.join(''));
  } catch { log.push('source: Git status or patch unavailable, copying eligible working files only'); }
  const trackedPublic = new Set();
  if (rels.some(rel => PUBLIC_SOURCE.includes(rel))) {
    try {
      for (const rel of git('ls-files', '-z', '--cached', '--', ...PUBLIC_SOURCE).split('\0')) {
        if (PUBLIC_SOURCE.includes(rel)) trackedPublic.add(rel);
      }
    } catch { log.push('source: could not confirm the tracked public files'); }
  }
  return rels.filter(rel => {
    if (trackedPublic.has(rel) || snapshotNameAllowed(rel)) return true;
    skipped.add(rel);
    return false;
  });
}
/** The direct-writes shadow under the vault history store (<data>/vault-history/<vault key>/shadow), never copied into a snapshot. */
const SHADOW = /^vault-history[\\/][^\\/]+[\\/]shadow$/i;
const ACTIVE = new Set(['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested', 'unknown']);
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };
const writeAtomic = (file, text) => { const tmp = `${file}.release-${process.pid}.tmp`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
// A copy in progress must never be the installed build. The only operation that publishes a build is
// a rename within its own volume. Before moving dist, keep an independent way back after a hard exit.
function buildFiles(dir, requireBuild = true) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) die('The build folder is missing or linked. This restore point may already have been used. Nothing was changed.');
  const files = walk(dir, (rel, entry) => {
    if (!entry.isDirectory() && !entry.isFile()) die('The build contains a link or special file: ' + rel);
    return true;
  });
  if (requireBuild && !files.some(rel => rel.startsWith('server' + path.sep))) die('The return folder has no server build. Nothing was changed.');
  return files;
}
function buildDigest(dir, files) {
  return fingerprint(Object.fromEntries(files.map(rel => [rel.replace(/\\/g, '/'), sha(path.join(dir, rel))])));
}
function swapBuild({ source, point, saved, expected, restore = false, beforeMove }) {
  const live = path.join(repo, 'dist'), exists = fs.existsSync(live);
  if (!exists && !restore) die('There is no current build to save. Use restore with the existing restore point.');
  if (fs.existsSync(saved)) die('The folder for the displaced build already exists. Nothing was changed.');
  const incoming = buildFiles(source), digest = buildDigest(source, incoming);
  if (expected !== undefined && digest !== expected) die('The saved build has changed since it was recorded. Nothing was changed.');
  const previous = exists ? buildFiles(live, false) : [], priorDigest = exists ? buildDigest(live, previous) : undefined;
  const separate = fs.statSync(repo).dev !== fs.statSync(point).dev;
  const ready = restore && !separate ? source : fs.mkdtempSync(path.join(separate ? repo : point, '.incoming-'));
  if (ready !== source && fingerprint(copyVerified(source, incoming, ready)) !== digest) die('The build changed during the copy. The installed build is untouched.');
  let aside = saved;
  if (exists && separate) {
    // Never ask a cross-volume move to copy and then partially remove a live build.
    const copy = fs.mkdtempSync(path.join(point, '.saving-'));
    if (fingerprint(copyVerified(live, previous, copy)) !== priorDigest) die('The installed build changed while being saved. It has not been moved.');
    fs.renameSync(copy, saved);
    aside = path.join(repo, '.outgoing-' + crypto.randomUUID());
  }
  beforeMove?.(priorDigest);
  if (exists) fs.renameSync(live, aside);
  try {
    fs.renameSync(ready, live);
  } catch (error) {
    if (exists && !fs.existsSync(live)) fs.renameSync(aside, live);
    throw error;
  }
  if (restore && separate) fs.renameSync(source, path.join(point, 'dist-restored-' + crypto.randomUUID()));
  if (exists && separate) {
    // Only the verified duplicate under our own temporary name is expendable. Keep any changed copy.
    try {
      if (buildDigest(aside, buildFiles(aside, false)) === priorDigest && buildDigest(saved, buildFiles(saved, false)) === priorDigest) {
        fs.rmSync(aside, { recursive: true });
      } else say('An extra copy of the displaced build was kept in ' + aside);
    } catch { say('An extra copy of the displaced build was kept in ' + aside); }
  }
}
/** A refusal that is thrown, not ended on: install --restart has the app closed by then and decides what comes next. */
class Refused extends Error {}
let catching = false;
const die = (message) => { if (catching) throw new Refused(message); console.error(`\nRefused: ${message}`); process.exit(2); };
const say = (...lines) => console.log(lines.join('\n'));

function walk(root, keep = () => true, base = root, out = []) {
  if (!fs.existsSync(root)) return out;
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, e.name), rel = path.relative(base, full);
    if (!keep(rel, e)) continue;
    if (e.isDirectory()) walk(full, keep, base, out); else if (e.isFile()) out.push(rel);
  }
  return out;
}
function copyVerified(fromRoot, rels, toRoot) {
  const files = {};
  for (const rel of rels) {
    const from = path.join(fromRoot, rel), to = path.join(toRoot, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to);
    const a = sha(from); if (a !== sha(to)) throw new Error(`copy mismatch: ${from}`);
    files[rel.replace(/\\/g, '/')] = a;
  }
  return files;
}
const fingerprint = (files) => crypto.createHash('sha256').update(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n')).digest('hex');

/**
 * Whether the MCP gateway and the build in dist can still talk (second review of claude/upgrade-sec-reads, item 2). The
 * gateway runs from this checkout's source (its start script runs server/mcp-gateway/index.ts here), not from dist; since
 * 2026-11-10 it sends its key only to a build that answers its proof (server/lib/delivery-proof.ts), and such a build
 * answers the gateway's reads only with that key. Undefined when the two match; otherwise the lines to say. Running the
 * gateway from the installed build, so that install and rollback carry it too, is the follow-up (docs/INTEGRATIONS.md).
 */
function gatewayMismatch() {
  const asks = fs.existsSync(path.join(repo, 'server', 'lib', 'delivery-proof.ts'));
  const answers = fs.existsSync(path.join(repo, 'dist', 'server', 'server', 'lib', 'delivery-proof.js'));
  if (asks === answers) return undefined;
  return asks
    ? ['The MCP gateway runs from this checkout\'s source, not from dist, and that source asks the app to prove it holds the gateway\'s key; the build now in dist is from before that check (2026-11-10).',
      'Until the two match, every gateway tool, writes included, says the gateway and the app are different versions, and nothing reaches the app through it.',
      'To match them: install a build with the check again (node scripts/release.mjs install --restart), or put this checkout\'s source back to the build in dist and restart the gateway (scripts/restart-gateway.ps1).']
    : ['The build now in dist answers the MCP gateway\'s reads only with its key (2026-11-10), and this checkout\'s gateway source is from before that, so a gateway on it reads without its key and its read tools fail.',
      'To match them: bring this checkout\'s source up to the build in dist and restart the gateway (scripts/restart-gateway.ps1).'];
}
const sayGatewayMismatch = () => { const lines = gatewayMismatch(); if (lines) say('', 'The MCP gateway and this build no longer match:', ...lines.map((l) => `  ${l}`)); };

/** What a build implements: its outbox schema and its access contract, read from the compiled files. */
function buildCompat(dist) {
  const store = path.join(dist, 'server', 'server', 'orchestration', 'store.js'), access = path.join(dist, 'server', 'shared', 'access.js');
  const schema = fs.existsSync(store) ? Number(/ORCH_SCHEMA = (\d+)/.exec(fs.readFileSync(store, 'utf8'))?.[1]) : undefined;
  const accessText = fs.existsSync(access) ? fs.readFileSync(access, 'utf8') : '';
  const contract = !accessText ? 0 : Number(/ACCESS_CONTRACT = (\d+)/.exec(accessText)?.[1] ?? 1);
  return { orchSchema: Number.isInteger(schema) ? schema : undefined, accessContract: contract };
}

/**
 * The healthy service on the port, or undefined: only that something answers as Agentic OS. Nothing that asks this reads
 * anything the page key guards, so it reads no key (review of claude/upgrade-sec-reads, finding 7).
 */
async function running() {
  try { const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) }); const j = await r.json(); return j?.ok ? j : undefined; } catch { return undefined; }
}
/**
 * For install --restart's idle checks, the one place here that reads what the page key guards: whose the running service
 * is. Since 2026-11-10 its health answer names no folder (security review H2), so it is proved (H1,
 * scripts/service-proof.mjs), which reads this data folder's page.key: `proven` when the service holds it, and then
 * `cookie` is what its reads need. `legacy`: a build from before that, which still names its folder and answers reads
 * without the key; it is never sent the key. `ours`: one of the two for this data folder.
 */
async function whoseIsIt(live) {
  const cookie = await provenCookie(port, data, { flow: 'install' });
  const legacy = !cookie && typeof live.dataDir === 'string' && path.resolve(live.dataDir).toLowerCase() === data.toLowerCase();
  return { ...live, proven: !!cookie, legacy, ours: !!cookie || legacy, ...(cookie ? { cookie } : {}) };
}
const SQLITE_UNREADABLE_GUARD = 'SQLite agent authority active but lattice.sqlite could not be read; resolve/export before installing or rolling back';

/** Detects whether SQLite is authoritative for managed agents/sessions in `dataDir`. */
function agentsSqliteAuthorityState(dataDir, state) {
  const markerFile = path.join(dataDir, 'lattice', 'agents-sqlite-authority.json');
  const markerExists = fs.existsSync(markerFile);
  const marker = markerExists ? readJson(markerFile) : undefined;
  const markerActive = markerExists && marker?.authoritative !== false;
  const stateFenceActive = state?.agentsCutover?.authoritativeStore === 'sqlite';
  return { active: markerActive || stateFenceActive, markerActive, stateFenceActive };
}

/** Reads authoritative managed sessions and actions strictly read-only from `data/lattice/lattice.sqlite`. */
function readAuthoritativeManagedFromSqlite(dataDir) {
  const dbPath = path.join(dataDir, 'lattice', 'lattice.sqlite');
  if (!fs.existsSync(dbPath)) return undefined;
  let raw;
  try {
    raw = new DatabaseSync(dbPath, { readOnly: true });
    const row = raw.prepare('SELECT value FROM metadata WHERE key = ?').get('agents_store:orchestration_state');
    if (!row || typeof row.value !== 'string') return undefined;
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== 'object' || !parsed.managed || !Array.isArray(parsed.managed.sessions) || !Array.isArray(parsed.managed.actions)) {
      return undefined;
    }
    return { sessions: parsed.managed.sessions, actions: parsed.managed.actions };
  } catch {
    return undefined;
  } finally {
    try { raw?.close(); } catch { /* ignore */ }
  }
}

// This predecessor was exercised with both authorities, including an ordinary save and a second startup
// on reader floors 6 and 7. Its SQLite reader and its legacy exporter have different compatibility limits.
// Match the reviewed clean source and verify the actual artifact, never a snapshot's editable compat.json.
const TRIAL_SOURCE = '652d25adcd46a8b97309437fb8ce2e0fdd6667a5a769ff5a3fa678a00a6fc6aa';
const EXPORT_WARNING = 'Build-only return with SQLite in charge. Do not export managed conversations from the returned build, through the app or its CLI. Its exporter may add or omit conversations. Use a corrected verified exporter only with separate authorization.';
const UNPROVEN_RETURN = 'Cannot verify a build-only return with SQLite authority preserved. Check the target manifest, build files, reader version and authority markers. Nothing was changed.';

/** Validate a build swap only. Never invoke an exporter, change an authority flag or repair a fence here. */
function sqliteBuildReturn(dist, manifest, states, state) {
  if (!agentsSqliteAuthorityState(data, state).active) return {};
  const lattice = states.find(s => s.store === 'lattice');
  const artifact = Array.isArray(manifest?.artifacts) && manifest.artifacts.find(a => a?.name === 'dist');
  const trial = manifest?.source?.clean === true && manifest.source.commit === '5133341fbf5c9380c6307b8c9a5152101b806c92'
    && manifest.source.fingerprint === TRIAL_SOURCE;
  const unproven = { problem: UNPROVEN_RETURN };
  if (!lattice || lattice.problem || lattice.ignoredByOlder || !lattice.sqliteOnlyFeatures?.includes('agents_sqlite')
    || !artifact || !(manifest.dataSchemas?.lattice?.reads >= lattice.minReader)) return unproven;
  let db;
  try {
    const exporter = path.join(dist, 'server', 'server', 'agents', 'registry-export.js');
    const preserves = /^export const PRESERVES_MANAGED_MEMBERSHIP = true;/m.test(fs.readFileSync(exporter, 'utf8'));
    if (!preserves && !trial) return unproven;
    const actual = buildCompat(dist);
    if (!(actual.orchSchema >= 7 && actual.accessContract >= 11)
      || treeHash(dist, rel => rel === MANIFEST_FILE).hash !== artifact.sha256) return unproven;
    db = new DatabaseSync(path.join(data, 'lattice', 'lattice.sqlite'), { readOnly: true });
    db.exec('BEGIN');
    const meta = db.prepare('SELECT value FROM metadata WHERE key = ?');
    const value = key => meta.get(key)?.value;
    const floor = db.prepare('PRAGMA user_version').get().user_version;
    if (floor !== lattice.minReader || (trial && floor !== 6 && floor !== 7)) return unproven;
    // The trial follows committed cutovers when the switches are unset. An explicit off stays off.
    const follows = (store, markerFile, fenceFile, digest) => {
      const flag = process.env['LATTICE_NATIVE_' + store.toUpperCase() + '_SQLITE']?.trim();
      if (flag && !/^(1|on|true|yes)$/i.test(flag)) return false;
      const marker = readJson(path.join(data, markerFile)), internal = JSON.parse(value(store + '_sqlite:authority'));
      const file = path.join(data, fenceFile), fence = readJson(file);
      const id = store === 'agents' ? fence?.agentsCutover?.cutoverId : fence?.cutoverId;
      if (marker?.version !== 1 || internal?.version !== 1 || typeof marker.updatedAt !== 'string') return false;
      return marker.authoritative === true && internal.authoritative === true
        && value(store + '_sqlite_authoritative') === '1' && value(store + '_store:initialized') === '1'
        && marker.cutoverId === internal.cutoverId && marker.cutoverId === id
        && marker[digest] === internal[digest] && marker[digest] === sha(file)
        && (store === 'agents'
          ? fence?.agentsCutover?.authoritativeStore === 'sqlite' && fence.schemaVersion > 7
            && Number.isInteger(marker.minReaderVersion) && marker.minReaderVersion <= manifest.dataSchemas.lattice.reads
            && ['cutoverAt', 'cutoverSnapshotPath', 'snapshotManifestPath', 'snapshotManifestSha256', 'agentsExportPath', 'agentsExportSha256']
              .every(key => typeof marker[key] === 'string' && typeof internal[key] === 'string')
            && marker.cutoverAt === internal.cutoverAt && marker.snapshotManifestSha256 === internal.snapshotManifestSha256
          : fence?.sqliteAuthoritative === true && typeof marker.tookAuthorityAt === 'string');
    };
    if (!follows('agents', 'lattice/agents-sqlite-authority.json', 'orchestration/state.json', 'fencedStateSha256')) return unproven;
    const rooms = lattice.sqliteOnlyFeatures.includes('rooms_sqlite') || value('rooms_sqlite_authoritative') === '1'
      || readJson(path.join(data, 'rooms', 'sqlite-authority.json'))?.authoritative === true;
    if (rooms && !follows('rooms', 'rooms/sqlite-authority.json', 'rooms/rooms.json', 'sentinelSha256')) return unproven;
    const { managed, schemaVersion } = JSON.parse(value('agents_store:orchestration_state'));
    if (!Number.isInteger(schemaVersion) || schemaVersion > actual.orchSchema) return unproven;
    if (!Array.isArray(managed.sessions) || !Array.isArray(managed.actions)) return unproven;
    const info = { sessions: managed.sessions, schema: schemaVersion, actual };
    if (preserves) return info;
    const ids = new Set(managed.sessions.map(s => s.id));
    const shadow = 'shadow_import:session:', withdrawn = 'withdrawn_session:';
    const records = db.prepare("SELECT key, value FROM metadata WHERE key GLOB 'shadow_import:session:*' OR key GLOB 'withdrawn_session:*'").all();
    const retained = db.prepare('SELECT 1 FROM execution_sessions WHERE id = ?');
    let unsafeExport = false;
    for (const { key, value } of records) {
      const row = JSON.parse(value);
      const tombstone = key.startsWith(withdrawn);
      const id = tombstone ? key.slice(withdrawn.length) : row.legacySessionId;
      const exec = tombstone ? row.executionSessionId : key.slice(shadow.length);
      if (!id || !exec) return unproven;
      if ((tombstone && ids.has(id)) || (!ids.has(id) && retained.get(exec))) unsafeExport = true;
    }
    return unsafeExport ? { ...info, warning: EXPORT_WARNING } : info;
  } catch {
    return unproven;
  } finally {
    db?.close();
  }
}

/** Fail before asking a running app to quit. The return path checks the snapshot and the data again. */
async function preflightSqliteReturn(live) {
  const state = readJson(path.join(data, 'orchestration', 'state.json'));
  if (!agentsSqliteAuthorityState(data, state).active) return;
  const dist = path.join(repo, 'dist'), manifest = distManifest(dist), states = readSchemaStates(data);
  const compat = rollbackCompat(states, manifest);
  if (!compat.ok) die('Cannot install safely. The current build cannot be restored over these stores. ' + compat.problems.join(' '));
  const check = sqliteBuildReturn(dist, manifest, states, state);
  if (check.problem) die(check.problem);
  if (live && identityVerdict(manifest, await observeIdentity({ port, dataDir: data })).identity !== 'matched') {
    die('The running build does not match the recovery build on disk. It was left running.');
  }
}

/** Managed work that a build change would interrupt or orphan, read from the data folder itself. */
function activeWork(ownFence = () => false) {
  const state = readJson(path.join(data, 'orchestration', 'state.json')), custody = readJson(path.join(data, 'orchestration', 'custody.json'));
  const custodyEntries = (custody?.records ?? []).filter(r => !['released', 'attested'].includes(r.state) && !ownFence(r)).map(r => `${r.sessionId.slice(0, 8)}/${r.actionId.slice(0, 8)}: ${r.state}`);
  let sessions = state?.managed?.sessions ?? [], actions = state?.managed?.actions ?? [];
  if (agentsSqliteAuthorityState(data, state).active) {
    const fromSqlite = readAuthoritativeManagedFromSqlite(data);
    if (!fromSqlite) {
      return { executing: [SQLITE_UNREADABLE_GUARD], queued: [], custody: custodyEntries };
    }
    sessions = fromSqlite.sessions;
    actions = fromSqlite.actions;
  }
  // An unknown outcome whose runtime custody the owner has attested is his verdict on it (the app applies it at its next
  // start); it holds no install (2026-11-04, after a failed Polaris start held one up twice).
  const attested = new Set((custody?.records ?? []).filter(r => r.state === 'attested').map(r => `${r.sessionId}/${r.actionId}`));
  const settledByAttestation = s => s.execution === 'unknown' && s.activeAction && attested.has(`${s.id}/${s.activeAction}`);
  return {
    executing: sessions.filter(s => ACTIVE.has(s.execution) && !settledByAttestation(s)).map(s => `${s.title} (${s.id.slice(0, 8)}): ${s.execution}`),
    queued: actions.filter(a => ['pending', 'transmitting'].includes(a.delivery)).map(a => `${a.sessionId.slice(0, 8)}/${a.id.slice(0, 8)}: ${a.delivery}`),
    custody: custodyEntries,
  };
}
/** ownFence: custody records this restore point placed itself (rollback fences), which restore is about to lift. */
async function guard({ needClosed = true, allowActive = false, ownFence } = {}) {
  const live = await running();
  if (needClosed && live) die(`Lattice Aspect is running on port ${port}. Quit it first (Lattice Aspect menu → Quit, or scripts/quit-app.ps1); nothing was changed.`);
  const work = activeWork(ownFence);
  if (!allowActive && (work.executing.length || work.queued.length || work.custody.length)) die(`managed work is not settled; nothing was changed.\n  running: ${work.executing.join('; ') || 'none'}\n  queued: ${work.queued.join('; ') || 'none'}\n  unresolved custody: ${work.custody.join('; ') || 'none'}\nResolve it in Lattice Aspect first.`);
  return work;
}
/** This account's SID (whoami.exe by its absolute path), once; undefined when it cannot be read. */
let ownSid;
function userSid() {
  if (ownSid !== undefined) return ownSid || undefined;
  try {
    const out = execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, windowsHide: true });
    ownSid = /"(S-1-\d+(?:-\d+)+)"\s*$/m.exec(out.trim())?.[1] ?? '';
  } catch { ownSid = ''; }
  return ownSid || undefined;
}
/** The folder to its owner, SYSTEM and Administrators alone, by SID: names are translated on a Windows that is not in English,
 * where the names failed (security review 6.3, M3; server/lib/folder-access.ts does the same). icacls by its absolute path. */
function protect(dir) {
  if (process.platform !== 'win32') return;
  const sid = userSid(); if (!sid) return;
  execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], { stdio: 'pipe', timeout: 60_000, windowsHide: true });
}
/** The backups folder itself, made here the first time and left to its owner then (beside a checkout outside the user folder it
 * would inherit every account's grants, and another account could leave a "snapshot" a rollback puts back). Already there:
 * left as it is; the service warns at start when it is open to others. */
function backupsRoot() {
  if (fs.existsSync(backups)) return;
  fs.mkdirSync(backups, { recursive: true });
  protect(backups);
}
function identity() {
  let head; try { head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { head = undefined; }
  const distFiles = Object.fromEntries(walk(path.join(repo, 'dist')).map(rel => [rel.replace(/\\/g, '/'), sha(path.join(repo, 'dist', rel))]));
  const asar = path.join(installed, 'resources', 'app.asar');
  // the build's exact identity, when it carries a manifest (A2); a build from before has none
  const manifest = distManifest(path.join(repo, 'dist'));
  return { appVersion: readJson(path.join(repo, 'package.json'))?.version, head, dist: fingerprint(distFiles), distFiles: Object.keys(distFiles).length, asar: fs.existsSync(asar) ? sha(asar) : undefined, ...buildCompat(path.join(repo, 'dist')), dataSchema: readJson(path.join(data, 'orchestration', 'state.json'))?.schemaVersion, ...(manifest ? { buildId: manifest.buildId, stamp: manifest.stamp } : {}) };
}

/** This data folder's instance for the receipts (data/instance.json, made once when missing unless create is false); undefined when it cannot be read or made. */
const instanceOf = (create = true) => { try { return ensureInstance(data, { create }); } catch { return undefined; } };
/** The receipts of one attempt (A2): files in <backups>/records/receipts/. One that cannot be written is said, never a gate. create: false for an attempt that must change nothing in the data folder (a refused rollback). */
const receiptsFor = (via, create = true) => installReceipts({ backups, instance: instanceOf(create), via, warn: (line) => say(line) });
/** The build an attempt expects, as its receipts name it: a manifest's identity, or explicitly unknown with why. */
function expectedOf(manifest, problem = 'missing') {
  if (manifest) return { buildId: manifest.buildId, stamp: manifest.stamp };
  return { unknown: true, reason: problem === 'missing' ? 'the build has no build manifest: it is from before identity reporting, so which build loads is not verified' : `its build manifest cannot be used (${problem}), so which build loads is not verified` };
}
const shortId = (id) => (id ? `${id.slice(0, 12)}…` : 'unknown');
/** Staging folders an interrupted install left: removed as removeStaging does (the node_modules link first, never through it). The caller holds the exclusive lease. */
function clearStaging() {
  let names = [];
  try { names = fs.readdirSync(path.join(backups, 'staging')); } catch { return; }
  for (const name of names) if (/^\d{8}-\d{6}-[0-9a-f]{6}$/.test(name) && !removeStaging(path.join(backups, 'staging', name))) say(`An earlier staging folder could not be removed whole (its node_modules link stayed): ${path.join(backups, 'staging', name)}. Remove the link with rmdir, never by deleting through it.`);
}

/**
 * The build itself, from frozen source (A2). The source is frozen into <backups>/staging/<attempt> and its stamp fixed;
 * run(dir, env) runs the build command there and resolves with { ok, why }; then the manifest is written into the staged
 * build, the build recorded and the staged build put in place of dist. Receipts: failed, or artifact-produced and
 * install-delivered. Resolves with { made } or { failed: why }; throws when the source cannot be frozen. The staging
 * folder is removed however it ends.
 */
async function buildFrozen({ shell, receipts, phase, run }) {
  clearStaging();
  const previousBuild = previousBuildOf(repo, backups);
  const stage = stageBuild({ repo, backups, attemptId: receipts.attemptId });
  say(`Froze the source to build from (${stage.frozen.files} files, ${stage.frozen.commit ? `commit ${stage.frozen.commit.slice(0, 12)}` : 'no commit'}${stage.frozen.clean ? '' : ', with uncommitted changes'}; stamp ${shortId(stage.stamp)}). Changes to the checkout from here on are not in this build.`);
  try {
    const buildEnv = channel === 'v2' ? { ...stage.env, AOS_V2_DEFAULT_REPO: repo } : stage.env;
    const built = await run(stage.dir, buildEnv);
    if (!built.ok) { receipts.write('failed', { ...(phase ? { phase } : {}), reason: `the build ${built.why}` }); return { failed: `the build ${built.why}` }; }
    const made = finishBuild(stage, { repo, shell, channel, previousBuild });
    recordBuild(backups, made.manifest);
    // the frozen files' content ids beside the record (A3): what the issues store checks an integration against; a record, never a gate
    try { recordBuildSources(backups, made.manifest, stage.sources); } catch (error) { say(`The build's source content ids could not be recorded (${error.message}); the issues store cannot confirm integrations in this build by their files.`); }
    const m = made.manifest;
    receipts.write('artifact-produced', { ...(phase ? { phase } : {}), expected: { ...expectedOf(m), manifestSha256: made.manifestSha256, artifactSha256: made.artifactSha256, ...(m.source.commit ? { sourceCommit: m.source.commit } : {}), dirty: !m.source.clean, sourceFingerprint: m.source.fingerprint }, ...(shell ? { shell: true } : {}) });
    const put = deliverBuild(stage, repo, { shell, channel });
    const same = put.artifactSha256 === made.artifactSha256;
    receipts.write('install-delivered', { ...(phase ? { phase } : {}), expected: { ...expectedOf(m), artifactSha256: made.artifactSha256 }, observed: { ...(put.artifactSha256 ? { artifactSha256: put.artifactSha256 } : {}) }, ...(shell ? { shell: true } : {}), ...(same ? {} : { reason: 'the build in dist is not byte for byte the one that was built' }) });
    if (!same) return { failed: 'the build put in dist is not byte for byte the one that was built', made };
    return { made };
  } finally {
    if (!removeStaging(stage.dir)) say(`The staging folder could not be removed whole (its node_modules link stayed): ${stage.dir}. Remove the link with rmdir, never by deleting through it.`);
  }
}

async function status() {
  const live = await running(), work = activeWork(), id = identity();
  say(`Lattice Aspect at ${repo}`, `  data: ${data}`, `  running: ${live ? `yes (port ${port})` : 'no'}`,
    `  build: version ${id.appVersion}, dist ${id.dist.slice(0, 16)}… (${id.distFiles} files), outbox schema ${id.orchSchema}, access contract ${id.accessContract}`,
    `  build identity: ${id.buildId ? `${shortId(id.buildId)} (stamp ${shortId(id.stamp)})` : 'not known: dist has no build manifest (a build from before identity reporting, or one not made by install)'}`,
    `  data outbox schema: ${id.dataSchema ?? 'none'}`, `  installed shell: ${id.asar ? `${id.asar.slice(0, 16)}…` : 'not found'}`,
    `  running managed work: ${work.executing.length}, queued sends: ${work.queued.length}, unresolved custody: ${work.custody.length}`);
}

async function snapshot(label, sourceOnly = false) {
  if (!/^[a-z0-9-]{1,40}$/i.test(label ?? '')) die('--label must be letters, digits and dashes.');
  await guard({ needClosed: !sourceOnly, allowActive: sourceOnly });
  const dest = path.join(backups, `${stamp()}-${label}`);
  if (fs.existsSync(dest)) die(`${dest} exists.`);
  backupsRoot(); fs.mkdirSync(dest, { recursive: true }); protect(dest);
  const log = [], manifest = { at: new Date().toISOString(), label, repo, data, identity: identity() };
  // Source: git's view (tracked + untracked, not ignored) plus the QA scripts the repository ignores.
  const skippedSource = new Set();
  const rels = snapshotSource(dest, log, skippedSource);
  const qa = walk(path.join(repo, 'qa'), (rel, e) => {
    if (CREDENTIAL.test(e.name)) { skippedSource.add('qa/' + rel.replaceAll('\\', '/')); return false; }
    return e.isDirectory() ? !/^(data|data-fake|desktop-profile|node_modules|out|shots|evidence|tmp)$/i.test(e.name) : /\.(mjs|mts|cjs|js|ts|tsx|cmd|ps1|md|json|html|css)$/i.test(e.name) && fs.lstatSync(path.join(repo, 'qa', rel)).size < 2 * 1024 * 1024;
  }).map(r => path.join('qa', r));
  const sourceRels = [...new Set([...rels, ...qa])].filter(r => {
    if (fs.lstatSync(path.join(repo, r), { throwIfNoEntry: false })?.isFile()) return true;
    skippedSource.add(r);
    return false;
  });
  manifest.source = copyVerified(repo, sourceRels, path.join(dest, 'source'));
  log.push(`source: ${Object.keys(manifest.source).length} files${skippedSource.size ? `, skipped: ${[...skippedSource].sort().join(', ')}` : ''}`);
  if (!sourceOnly) {
    manifest.dist = copyVerified(path.join(repo, 'dist'), walk(path.join(repo, 'dist')), path.join(dest, 'dist-before'));
    log.push(`dist-before: ${Object.keys(manifest.dist).length} files`);
    if (canonicalTarget && fs.existsSync(path.join(installed, 'resources', 'app.asar'))) {
      fs.mkdirSync(path.join(dest, 'installed'), { recursive: true });
      fs.copyFileSync(path.join(installed, 'resources', 'app.asar'), path.join(dest, 'installed', 'app.asar'));
      const releaseDir = releaseDirForChannel();
      const setup = findSetupIn(releaseDir);
      if (setup) fs.copyFileSync(path.join(releaseDir, setup), path.join(dest, 'installed', setup));
      log.push(`installed: app.asar${setup ? ` and ${setup}` : ''}`);
    }
    // Application data, without the regenerable map graphs, without the direct-writes shadow (a plaintext copy of every
    // note, kept only while a Trusted agent's turn runs and rebuilt by the next one: server/vault/direct-writes.ts) and without
    // anything named like a credential.
    const skipped = [];
    const dataRels = walk(data, (rel, e) => {
      if (CREDENTIAL.test(e.name)) { skipped.push(rel); return false; }
      return !e.isDirectory() || (rel !== 'graphs' && !SHADOW.test(rel));
    });
    manifest.data = copyVerified(data, dataRels, path.join(dest, 'data'));
    log.push(`data: ${Object.keys(manifest.data).length} files${skipped.length ? `, skipped (credential-like names): ${skipped.join(', ')}` : ''}`);
  }
  manifest.log = log;
  fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify(manifest, null, 1));
  fs.writeFileSync(path.join(dest, 'compat.json'), JSON.stringify({ appVersion: manifest.identity.appVersion, head: manifest.identity.head, dist: manifest.identity.dist, orchSchema: manifest.identity.orchSchema, accessContract: manifest.identity.accessContract, asar: manifest.identity.asar, dataSchema: manifest.identity.dataSchema, ...(manifest.identity.buildId ? { buildId: manifest.identity.buildId } : {}) }, null, 1));
  fs.writeFileSync(path.join(dest, 'ROLLBACK.md'), `# Roll back to this snapshot\n\nTaken ${manifest.at} (${label}). Build: outbox schema ${manifest.identity.orchSchema}, access contract ${manifest.identity.accessContract}, dist ${manifest.identity.dist}.\n\n1. Quit Lattice Aspect (nothing may be running).\n2. \`node scripts/release.mjs rollback --to "${dest}" --dry-run\` to see what an older build cannot run.\n3. The same without --dry-run swaps the build (dist) from a copy of dist-before; this folder is never modified.\n4. \`node scripts/release.mjs restore --from <restore point>\` returns to the build and data it replaced.\n\nSee docs/UPGRADE-ROLLBACK.md.\n`);
  say(`Snapshot: ${dest}`, ...log.map(l => `  ${l}`));
  return dest;
}

/**
 * Since 2026-10-27 the vault, the owner's name and the Aura/Nova readiness come from data/config.json, not the code
 * (PR #11). An installed app whose data shows earlier use (seeded projects) but whose config lacks them would lose
 * them, so install refuses until they are there. --allow-new-defaults installs anyway.
 */
function checkOwnerConfig() {
  if (process.argv.includes('--allow-new-defaults')) return;
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')); } catch { /* missing: checked below */ }
  let seeded = [];
  try { seeded = JSON.parse(fs.readFileSync(path.join(data, 'workspace.json'), 'utf8')).seeded ?? []; } catch { /* a new data folder */ }
  if (!seeded.length) return;
  const missing = ['vaultPath', 'ownerName', 'remoteAgents'].filter((k) => cfg[k] === undefined);
  if (missing.length) die(`${path.join(data, 'config.json')} lacks ${missing.join(', ')}. This build no longer assumes them; add them first (vaultPath: your vault folder, "ownerName": your name, "remoteAgents": true), or pass --allow-new-defaults.`);
}

const PRESERVE_HOSTS_INSTALL_REFUSAL = '--preserve-hosts is not allowed on install: host survival applies only to a restart of the same build, because an install changes the build and retires previous hosts. Resolve live work first, or use scripts/quit-app.ps1 -PreserveHosts only for a same-build restart. Nothing was changed.';
async function install(shell) {
  const plan = flag('restart') ? restartPlan() : undefined;
  if (flag('preserve-hosts') && flag('no-preserve-hosts')) die('Cannot combine --preserve-hosts and --no-preserve-hosts. Nothing was changed.');
  if (flag('preserve-hosts')) die(PRESERVE_HOSTS_INSTALL_REFUSAL);
  const requestedGatewayPort = plan ? plan.gatewayPort : (opt('gateway-port') !== undefined ? Number(opt('gateway-port')) : (channel === 'v2' ? 0 : 4875));
  // Side-by-side release guard (WP-2.5 I1–I7, I10–I11): runs before config check, idle check, lease, snapshot, build, or NSIS call.
  guardReleaseTarget('install', { shell, gatewayPort: requestedGatewayPort, appExe: plan?.exe });
  checkOwnerConfig();
  // This build's page gets its approval token through a cookie the shell sets (docs/UPGRADE-ROLLBACK.md); under an older shell it could read but change nothing.
  const asar = path.join(installed, 'resources', 'app.asar');
  if (!shell && canonicalTarget && fs.existsSync(asar) && !fs.readFileSync(asar).includes('page-key.js')) die('this build needs a newer desktop shell. Run: node scripts/release.mjs install --shell. Nothing was changed.');
  // --restart: the running app is asked whether it is idle before the wait for the lease, so a refusal comes at once.
  if (plan) await refuseUnlessIdle();
  // The lease first, then the checks: what guard() reads (the app closed, managed work settled) is read once the wait is
  // over. Every refusal below ends the process, which releases the lease; so does Ctrl+C, once the build it reached has ended.
  const wait = Number(opt('lease-wait', '30'));
  const lease = await holdForScript({ class: 'exclusive', label: `install${channel === 'v2' ? ' (v2)' : ''}${shell ? ' with the shell' : ''}${plan ? ' and restart' : ''}`, command: `node scripts/release.mjs ${argv.join(' ')}`, cwd: repo, waitMs: (Number.isFinite(wait) && wait >= 0 ? Math.min(240, wait) : 30) * 60_000, say, ...(plan ? { stop: (why) => plan.interrupted(why) } : {}) });
  if (plan) return installAndRestart(shell, plan, lease);
  await guard();
  await preflightSqliteReturn();
  const snap = await snapshot('pre-install');
  // built from frozen source in a staging folder (A2): dist is replaced only by a build that finished
  const receipts = receiptsFor('install');
  const buildScript = shell ? profile.buildScript : 'build';
  let result;
  try {
    result = await buildFrozen({ shell, receipts, run: async (dir, env) => {
      say(`Building (npm run ${buildScript})…`);
      const build = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', buildScript], { cwd: dir, env, stdio: 'inherit', shell: process.platform === 'win32' });
      return build.status === 0 ? { ok: true } : { ok: false, why: `ended with code ${build.status}` };
    } });
  } catch (error) {
    receipts.write('failed', { reason: `the source could not be frozen to build from (${error.message})`.slice(0, 800) });
    die(`the source could not be frozen to build from (${error.message}); dist was not changed.`);
  }
  if (result.failed && !result.made) die(`${result.failed}; dist was not changed, and the snapshot ${snap} holds the build that is there.`);
  if (result.failed) die(`${result.failed}; restore the previous build with: node scripts/release.mjs rollback --to "${snap}"`);
  if (shell && canonicalTarget) {
    const releaseDir = releaseDirForChannel();
    const setup = findSetupIn(releaseDir);
    if (!setup) die('no installer was produced.');
    guardReleaseTarget('install', { shell: true, gatewayPort: requestedGatewayPort, setupFileName: setup, afterBuild: true });
    // v2 uses a fixed destination (electron-builder.v2.json + desktop/installer-v2.nsh rejects /D=): pass /S only (I2, I10).
    const r = spawnSync(path.join(releaseDir, setup), ['/S'], { stdio: 'inherit' });
    if (r.status !== 0) die(`the installer exited with ${r.status}.`);
  }
  const delivered = { at: new Date().toISOString(), ...identity(), attemptId: receipts.attemptId };
  fs.writeFileSync(path.join(snap, 'delivered.json'), JSON.stringify(delivered, null, 1));
  lease.release();
  say(`Build identity: ${shortId(result.made.manifest.buildId)} (stamp ${shortId(result.made.manifest.stamp)}). Not confirmed: this install does not open the app (install --restart does, and confirms the build it reports).`);
  say(`Installed. Build ${delivered.dist.slice(0, 16)}… (outbox schema ${delivered.orchSchema}, access contract ${delivered.accessContract}).`, `Rollback: node scripts/release.mjs rollback --to "${snap}" --dry-run`);
}

/**
 * What install --restart works with (upgrade plan 1.5): the app's executable, the helpers that close and open it, the
 * gateway's port and the limit of each wait. Every one has a flag, so a rehearsal or a test points the whole flow at
 * stand-ins. A target that is not this checkout's own installed app must name them all: a run on a copy never falls back
 * to the real app, its port or its backups.
 */
function restartPlan() {
  if (flag('preserve-hosts') && flag('no-preserve-hosts')) die('Cannot combine --preserve-hosts and --no-preserve-hosts. Nothing was changed.');
  if (flag('preserve-hosts')) die(PRESERVE_HOSTS_INSTALL_REFUSAL);
  if (canonicalTarget && flag('allow-hidden-desktop')) die('--allow-hidden-desktop is not allowed on a real install: it would allow opening Lattice Aspect on a hidden desktop where no one can see it. Stand-in installs (--no-shell or a separate --repo) keep it for isolated tests. Nothing was changed.');
  const named = (name) => opt(name) !== undefined;
  const missing = ['port', 'backups', 'app-exe', 'close-with', 'open-with', 'gateway-port'].filter((name) => !named(name));
  if (!canonicalTarget && missing.length) die(`install --restart on a copy must name its own stand-ins; missing: ${missing.map((name) => `--${name}`).join(', ')}. Nothing was changed.`);
  const seconds = (name, fallback, max) => { const v = Number(opt(name)); return Number.isFinite(v) && v > 0 ? Math.min(max, v) : fallback; };
  const gatewayPort = named('gateway-port') ? Number(opt('gateway-port')) : (channel === 'v2' ? 0 : 4875);
  if (!Number.isInteger(gatewayPort) || gatewayPort < 0 || gatewayPort > 65535 || gatewayPort === port) die('--gateway-port must be a port other than the service\'s, or 0 for no gateway to wait for. Nothing was changed.');
  // --restart-gateway: the gateway is ended by the PID listening on its port, checked by its command line, and started again
  // with its own start script (restart-gateway.ps1). Without the flag nothing restarts it. A copy names its own start script.
  const restartGateway = flag('restart-gateway');
  if (restartGateway && !gatewayPort) die('--restart-gateway needs a gateway port. Nothing was changed.');
  if (restartGateway && !canonicalTarget && !named('gateway-start')) die('install --restart --restart-gateway on a copy must name its own --gateway-start. Nothing was changed.');
  // An install changes the build, so previous hosts are always retired and never preserved across an install.
  const preserveHosts = false;
  const defaultExe = channel === 'v2' ? path.join(installed, `${profile.executableName}.exe`) : path.join(installed, 'Agentic OS.exe');
  const opener = path.resolve(opt('open-with', path.join(HERE, 'open-app.ps1')));
  const uiChecker = path.resolve(opt('ui-check', path.join(HERE, 'check-app-ui.ps1')));
  const checkUi = flag('require-ui') || named('ui-check') || (process.platform === 'win32' && (canonicalTarget || /\.ps1$/i.test(opener)));
  const plan = {
    exe: path.resolve(opt('app-exe', defaultExe)), closer: path.resolve(opt('close-with', path.join(HERE, 'quit-app.ps1'))), opener,
    uiChecker, checkUi, uiWait: seconds('ui-wait', 15, 120), allowHiddenDesktop: flag('allow-hidden-desktop'),
    gatewayPort, closeWait: seconds('close-wait', 90, 600), healthWait: seconds('health-wait', 120, 900), gatewayWait: seconds('gateway-wait', 30, 300), buildMinutes: seconds('build-minutes', 20, 120),
    restartGateway, preserveHosts, gatewayRestarter: path.join(HERE, 'restart-gateway.ps1'), gatewayStart: opt('gateway-start') ? path.resolve(opt('gateway-start')) : undefined, gatewayEntry: opt('gateway-entry'),
    /** Where an interrupt or an error finds it: checking, closing, closed, installing, opening, starting, returning, rolling-back, done. */
    phase: 'checking', steps: [], marker: undefined, running: undefined, was: undefined, snap: undefined, point: undefined, openedAt: undefined, rolledBack: false, shell: false,
  };
  // what would otherwise be found out with the app already closed
  for (const helper of [plan.closer, plan.opener, ...(plan.checkUi ? [plan.uiChecker] : [])]) if (!fs.existsSync(helper)) die(`the helper ${helper} is not there. Nothing was changed.`);
  if (/\.ps1$/i.test(plan.opener) && !fs.existsSync(plan.exe)) die(`the app's executable is not at ${plan.exe}; name it with --app-exe. Nothing was changed.`);
  if (process.platform === 'win32' && !plan.allowHiddenDesktop && (canonicalTarget || /\.ps1$/i.test(plan.opener) || (plan.checkUi && /\.ps1$/i.test(plan.uiChecker)))) {
    const desktopHelper = /\.ps1$/i.test(plan.uiChecker) ? plan.uiChecker : path.join(HERE, 'check-app-ui.ps1');
    const verdict = callerDesktopVerdict(checkCallerDesktop({ helper: desktopHelper }));
    if (!verdict.ok) die(verdict.refusal);
  }
  // Ctrl+C, a closed console or a lost lease (holdForScript calls this). What the command started is ended. On a signal
  // the process ends right after, so where things stand and what to run next is said here. A lost lease ends only the
  // build, which then counts as failed and takes the usual way back.
  plan.interrupted = (why) => {
    plan.running?.stop(`was interrupted (${why})`);
    if (!/^SIG/.test(why) || plan.phase === 'checking' || plan.phase === 'done') return;
    say('', `Interrupted (${why}) while ${PHASE[plan.phase]}. Nothing more is tried. Where things stand:`, ...standing(plan), 'Next:', ...nextSteps(plan));
  };
  return plan;
}
const PHASE = { closing: 'Lattice Aspect was being closed', closed: 'Lattice Aspect was closed and the snapshot was being taken', installing: 'the new build was being installed', opening: 'Lattice Aspect was being opened', starting: 'Lattice Aspect was coming up', returning: 'the rejected build was being closed', 'rolling-back': 'the last good build was being put back' };
const short = (fingerprint) => (fingerprint ? `${fingerprint.slice(0, 16)}…` : 'unreadable');
/** The flags that point this command at a copy, for a command it prints to be run on the same copy. */
const copyFlags = () => `${channel === 'v2' ? ' --channel v2' : ''}${opt('install-dir') ? ` --install-dir "${installed}"` : ''}${opt('repo') ? ` --repo "${repo}"` : ''}${opt('data') ? ` --data "${data}"` : ''}${opt('port') ? ` --port ${port}` : ''}${opt('backups') ? ` --backups "${backups}"` : ''}${flag('no-shell') ? ' --no-shell' : ''}`;
const distNow = () => { try { return identity().dist; } catch { return undefined; } };

/** Where an install --restart that did not finish left things. answering: what the health route said, when it was asked. */
function standing(plan, answering) {
  const now = distNow(), was = plan.was?.dist;
  const build = !now ? 'The build in dist could not be read'
    : now === was ? `dist holds the build from before the install (${short(now)})`
    : plan.rolledBack ? `dist holds ${short(now)}, which is NOT the build from before the install (${short(was)}), though the rollback ran`
    : plan.phase === 'installing' ? `dist was being replaced (${short(now)}) and may be incomplete`
    : `dist holds the new build (${short(now)})`;
  return [
    `  - ${build}.`,
    `  - ${answering === undefined ? `Whether Lattice Aspect runs was not looked at: GET http://127.0.0.1:${port}/api/health says.` : answering ? `Lattice Aspect answers on port ${port}.` : `Nothing healthy answers on port ${port}: Lattice Aspect is closed, or a start that failed is still there.`}`,
    plan.snap ? `  - The snapshot from before the install is ${plan.snap}${fs.existsSync(path.join(plan.snap, 'restart.json')) ? '; restart.json there holds every step of this attempt' : ''}.` : '  - No snapshot was taken, since nothing was replaced.',
    ...(plan.point ? [`  - The rejected build is kept in ${path.join(plan.point, 'dist')}.`] : []),
  ];
}

/** What to run next, in order, after an install --restart that did not finish. */
function nextSteps(plan) {
  const flags = copyFlags(), open = `  - Open Lattice Aspect: ${helperCommand(plan.opener, { executable: plan.exe })}`;
  const oldShell = plan.shell ? [`  - The desktop shell was replaced as well. If the app still does not start, put the earlier one back with Lattice Aspect closed: "${path.join(plan.snap, 'installed')}\\${profile.artifactPrefix}-*.exe" /S`] : [];
  const leftover = '  - Make sure no start that failed is still on screen (an error dialog): dismiss it, so Lattice Aspect is closed.';
  if (distNow() === plan.was?.dist) return [...(plan.openedAt ? [leftover] : []), open, ...oldShell];
  return [leftover, `  - Put the last good build back: node scripts/release.mjs rollback --to "${plan.snap}"${flags}`, open, ...oldShell];
}

/**
 * install --restart, the idle check: refuses, each reason in plain words, unless closing the app now would cut nothing
 * off. Managed work is read from the data folder as guard() reads it. A live terminal, a voice call and what the pause
 * lists as running or waiting are asked of the running app (release-restart.mjs). Returns the service's health answer, or
 * undefined when the app is not running.
 */
async function refuseUnlessIdle() {
  const found = await running(), live = found && (await whoseIsIt(found)), reasons = [];
  if (live && !live.ours) die(`the service on port ${port} did not prove it holds the page key of ${data}: it is not this app, and it was not closed. Nothing was changed.`);
  // An install changes the build, so hosted work is never treated as "will survive": refuse on live work as before.
  const idle = live ? await idleProblems({ port, cookie: live.cookie, preserveHosts: false, sameBuild: false }) : { problems: [], notes: [] };
  const work = activeWork(() => false);
  if (work.executing.length || work.queued.length || work.custody.length) reasons.push(`Managed work is not settled (running: ${work.executing.join('; ') || 'none'}; queued: ${work.queued.join('; ') || 'none'}; unresolved custody: ${work.custody.join('; ') || 'none'}). Resolve it in Lattice Aspect first.`);
  reasons.push(...idle.problems);
  if (reasons.length) die(`Lattice Aspect is not idle, so it was not closed and nothing was changed.\n${reasons.map((r) => `  - ${r}`).join('\n')}`);
  for (const note of idle.notes) say(note);
  // the answer without the key's cookie, so nothing later can write it into a record
  return live && { ...live, cookie: undefined };
}

/**
 * Whether the installed setup has the MCP gateway module off (upgrade plan 5.2; shared/modules.ts resolveModules, read the
 * same way here because this plain script cannot import it): AGENTIC_OS_MODULES_OFF names it (or all); else data/config.json
 * says "modules": { "mcp-gateway": false }; else, with no config.json at all, a new install has it off unless
 * AGENTIC_OS_MODULE_DEFAULTS=all. A config.json that does not name the module has it on in an earlier install, and off in
 * a folder data/config-origin.json records as a new install (server/config/origin.ts, 2026-11-26), as the app reads it.
 * With no record yet (the app has not started on a build that keeps one) the earlier reading stands: that is what the
 * app's first start decides for a folder that already holds its state, which every folder this tool installs over does.
 */
function gatewayModuleOff(env = process.env, dir = data) {
  const named = (env.AGENTIC_OS_MODULES_OFF ?? '').split(',').map((x) => x.trim().toLowerCase());
  if (named.includes('all') || named.includes('mcp-gateway')) return true;
  const allOn = (env.AGENTIC_OS_MODULE_DEFAULTS ?? '').trim().toLowerCase() === 'all';
  const file = path.join(dir, 'config.json');
  if (!fs.existsSync(file)) return !allOn;
  let newInstall = false;
  try { newInstall = JSON.parse(fs.readFileSync(path.join(dir, 'config-origin.json'), 'utf8'))?.legacy === false; } catch { /* no record: an earlier install */ }
  try {
    const switched = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))?.modules?.['mcp-gateway'];
    if (typeof switched === 'boolean') return !switched;
    return newInstall && !allOn;
  } catch { return false; }
}

/**
 * install --restart (upgrade plan 1.5), once the exclusive lease is held:
 *  (a) the idle check again, since the wait for the lease may have been long;
 *  (c) the "updating" marker for the gateway, then the app is asked to quit through its own quit path (scripts/quit-app.ps1);
 *  (d) the snapshot and the install, as install does them, the build with a time limit and its output kept;
 *  (e) the app is opened detached through Explorer (scripts/open-app.ps1);
 *  (f) a wait, with a limit, for /api/health and for the build it reports (A2), then for the gateway's port;
 *  (g) one summary: the build before and after, the rollback point, how long the app was down.
 * A new build that does not come up is rejected: whatever of it started is closed, the snapshot's build is put back with
 * rollback(), the app is opened and its health read once more. If that fails as well it stops and says where things
 * stand and what to run next. Nothing is tried twice. It ends with 0 installed and healthy, 2 refused with nothing
 * changed, 3 installed and healthy but the gateway does not answer, 4 rejected with the last good build back and healthy,
 * 5 stopped part-way.
 *
 * Coming up means the build that was put in place answers (A2): the service on the port proves it holds this data
 * folder's page key and reports exactly the build id and stamp the manifest names. A healthy answer from anything else,
 * an old process still on the port among them, rejects the new build. A build put back that has no manifest (one from
 * before identity reporting) comes up on its health alone, and its identity is said to be unknown, never inferred.
 * Every step leaves a receipt (receipts below), the failed attempt's included.
 */
async function installAndRestart(shell, plan, lease) {
  const step = (name, detail = {}) => { plan.steps.push({ step: name, at: new Date().toISOString(), ...detail }); };
  const said = (r) => r.result?.message ?? (r.out.split(/\r?\n/).filter(Boolean).pop() || (r.timedOut ? 'it ran over its time limit' : `it ended with code ${r.code}`));
  /** This attempt's receipts, from its snapshot on (A2): nothing was attempted before it. */
  let receipts;
  const keepRecord = (outcome, extra = {}) => {
    if (!plan.snap) return;
    try { fs.writeFileSync(path.join(plan.snap, 'restart.json'), JSON.stringify({ at: new Date().toISOString(), outcome, repo, data, port, exe: plan.exe, closer: plan.closer, opener: plan.opener, gatewayPort: plan.gatewayPort, before: plan.was, ...(receipts ? { attemptId: receipts.attemptId, receipts: receipts.written.map((r) => r.id) } : {}), ...extra, steps: plan.steps }, null, 1)); } catch { /* a record, never a gate */ }
  };
  const end = (code) => { plan.phase = 'done'; plan.marker?.end(); lease.release(); process.exit(code); };
  /**
   * Opens the app and waits for its health route, then for the build it reports to be the build in dist (A2):
   * { up: { health, ms, at }, seen } or { why, seen? }. seen: what the service reported, and the verdict.
   */
  const openAndWait = async ({ phase } = {}) => {
    const read = readManifest(path.join(repo, 'dist', MANIFEST_FILE)), manifest = read.manifest, expected = expectedOf(manifest, read.problem);
    const write = (stage, fields) => receipts?.write(stage, { phase, expected, ...fields });
    plan.phase = 'opening';
    plan.openedAt = new Date().toISOString();
    write('restart-attempted', {});
    const opened = await runHelper(plan.opener, { executable: plan.exe, ...(plan.allowHiddenDesktop ? { allowHiddenDesktop: true } : {}) }, 60_000);
    step('open', { code: opened.code, out: opened.out });
    if (opened.code !== 0) { const why = `it could not be opened (${said(opened)})`; write('failed', { reason: why.slice(0, 800) }); return { why }; }
    plan.phase = 'starting';
    say(`Opened Lattice Aspect. Waiting up to ${plan.healthWait} s for /api/health on port ${port}…`);
    const up = await waitForHealth(port, plan.healthWait * 1000);
    if (!up) {
      step('health', { answered: false });
      const why = `it did not answer /api/health on port ${port} within ${plan.healthWait} s of being opened`;
      write('failed', { observed: { health: 'no-answer' }, reason: why });
      return { why };
    }
    // the build it reports, read only from a service that proves this data folder's key, for what is left of the wait
    const seen = await waitForIdentity({ port, dataDir: data, expected: manifest, limitMs: Math.max(3000, plan.healthWait * 1000 - up.ms), prove: (p, d) => provenCookie(p, d, { flow: 'install' }) });
    const ui = plan.checkUi
      ? await waitForAppUi({
        helper: plan.uiChecker,
        port,
        executable: plan.exe,
        title: channel === 'v2' ? profile.productName : '',
        startedAfter: plan.openedAt,
        allowHiddenDesktop: plan.allowHiddenDesktop,
        limitMs: plan.uiWait * 1000,
      })
      : undefined;
    step('health', { ms: up.ms, identity: seen.identity, ...(ui ? { ui } : {}) });
    const observed = { health: 'answered', ms: up.ms, ...(seen.observed.proven !== undefined ? { proven: seen.observed.proven } : {}), ...(seen.observed.version ? { version: seen.observed.version } : {}), ...(seen.observed.build ? { build: seen.observed.build } : {}), identity: seen.identity, ...(ui ? { ui } : {}) };
    write('health-observed', { observed, ...(seen.identity === 'unknown' ? { reason: seen.why } : {}) });
    if (seen.identity === 'mismatched') {
      const why = `it answered /api/health on port ${port}, but not as the build in dist: ${seen.why}`;
      write('failed', { observed, reason: why.slice(0, 800) });
      return { why, seen };
    }
    if (ui && !ui.ok) {
      const why = `it answered /api/health on port ${port}, but has neither a visible window nor a tray icon (${ui.reason})`;
      write('failed', { observed, reason: why.slice(0, 800) });
      return { why, seen, uiFailed: true };
    }
    if (seen.identity === 'matched') write('identity-confirmed', { observed });
    return { up: { ...up, at: Date.now(), ...(ui ? { ui } : {}) }, seen };
  };
  /** The identity line of a summary: confirmed, or explicitly not known (a build from before manifests). */
  const identityLine = (seen) => (seen?.identity === 'matched'
    ? `${shortId(seen.observed.build?.buildId)}, confirmed: the service proved this data folder's key and reports exactly that build${seen.observed.build?.bootId ? ` (boot ${seen.observed.build.bootId.slice(0, 8)})` : ''}. The MCP gateway runs from the checkout's source and is not part of this confirmation`
    : `not known: ${seen?.why ?? 'it was not read'}. Health answers; which build loaded is unverified`);
  /**
   * The gateway is a separate process that an install does not restart (unless --restart-gateway): it is looked at and said,
   * and decides no rollback. A connection to its port says nothing about its reads (review of claude/upgrade-sec-reads,
   * finding 5), so it must also say, in a check made since the app came back, that the service proved it holds its key.
   * restart: false on the way back from a rejected build (second review, item 2). The gateway runs from this checkout's
   * source, which is the new code; restarting it in front of the last good build, older, would leave every tool answering
   * that the two are different versions. So it is only looked at there, and what it says is told.
   */
  const gatewayHelper = () => ({ port: plan.gatewayPort, ...(plan.gatewayStart ? { start: plan.gatewayStart } : {}), ...(plan.gatewayEntry ? { entry: plan.gatewayEntry } : {}) });
  const gatewayAfter = async (was, upAt, { restart = plan.restartGateway } = {}) => {
    if (!plan.gatewayPort) return { ok: true, text: 'not looked at (--gateway-port 0)' };
    // upgrade plan 5.2: with the MCP gateway module off the app answers none of the gateway's requests, so its reads are not
    // looked for (nor a key or a port to fix): said, and no rollback
    if (gatewayModuleOff()) return { ok: true, text: 'not looked at: the MCP gateway module is switched off on this install (Settings, Modules), so the app answers none of its requests' };
    if (restart) {
      say(`Restarting the MCP gateway on port ${plan.gatewayPort} (--restart-gateway)…`);
      // tree: false: the gateway the helper starts must outlive the helper, even past its time limit
      const restarted = await runHelper(plan.gatewayRestarter, { ...gatewayHelper(), waitSeconds: plan.gatewayWait }, (plan.gatewayWait + 90) * 1000, process.env, { tree: false });
      step('gateway', { code: restarted.code, out: restarted.out });
      if (restarted.code !== 0) return { ok: false, text: `NOT restarted: ${said(restarted)} Restart it by hand: ${helperCommand(plan.gatewayRestarter, gatewayHelper())}` };
    }
    if (!(await waitForPort(plan.gatewayPort, was || restart ? plan.gatewayWait * 1000 : 0))) return { ok: false, text: `NOT answering on port ${plan.gatewayPort}${was ? ` within ${plan.gatewayWait} s, though it was before the install` : ', and it was not before the install either'}. It is a separate process that an install does not restart (docs/MCP-GATEWAY.md): start it again.` };
    const reads = await waitForGatewayReads({ file: gatewayBackendFile(channelEnv), gatewayPort: plan.gatewayPort, servicePort: port, since: upAt, limitMs: plan.gatewayWait * 1000 });
    if (reads.ok) return { ok: true, text: `answering on port ${plan.gatewayPort}, and reading from the service with its key${restart ? ' (restarted)' : ''}` };
    const command = helperCommand(plan.gatewayRestarter, gatewayHelper());
    const next = {
      'older-build': 'They match again once a build of Lattice Aspect with the check is installed (an install --restart that comes up); until then each gateway tool says the gateway and the app are different versions, and nothing reaches the app through it.',
      key: `If its delivery key file (data\\mcp\\delivery.key) was replaced while Lattice Aspect ran, restart Lattice Aspect; otherwise make the gateway's AOS_MCP_DELIVERY_KEY_FILE name this app's key file and restart it: ${command}`,
      port: `Point the gateway's AOS_MCP_BACKEND at port ${port} and restart it: ${command}`,
      absent: `It asks again every few seconds; if it stays so, restart it: ${command}`,
      silent: `It asks again every few seconds; if it stays so, restart it: ${command}`,
      unavailable: `Its start script must set AOS_MCP_DELIVERY_KEY_FILE to this app's data\\mcp\\delivery.key (docs/MCP-GATEWAY.md); then restart it: ${command}`,
    }[reads.kind] ?? `Its read tools fail until it is restarted: ${command} (or add --restart-gateway to install --restart).`;
    return { ok: false, text: `answering on port ${plan.gatewayPort}, but NOT reading from the service: ${reads.why}. ${next}` };
  };

  plan.was = identity();
  const gatewayWas = plan.gatewayPort ? await portAnswers(plan.gatewayPort) : undefined;
  const live = await refuseUnlessIdle();
  await preflightSqliteReturn(live);
  // The gateway is told first, then the app is asked to quit. The marker counts for as long as every limit below adds up
  // to; the gateway believes none for longer than an hour.
  try { plan.marker = beginUpdate({ file: updateMarkerFile(channelEnv), what: 'install', minutes: Math.ceil(plan.closeWait / 60 + plan.buildMinutes + (shell ? 10 : 0) + 2 * plan.healthWait / 60 + 5) }); } catch (error) { say(`The "updating" marker could not be written (${error.message}): while the app is down the gateway says it is not running, as before.`); }
  let downSince;
  if (live) {
    plan.phase = 'closing';
    say(`Closing ${profile.productName} on port ${port} through its own quit path…`);
    downSince = Date.now();
    // the helper may ask and wait -WaitSeconds, and up to 30 s more for a request taken late, after its own start, a proof and a
    // status request (5 s and 10 s at most), its compile and process queries: 90 s over the wait leaves those room (2026-11-11)
    // the helper asks whether work is running with the page key of this data folder, once the service proved it holds it
    const closed = await runHelper(plan.closer, { port, executable: plan.exe, waitSeconds: plan.closeWait, dataDir: data, ...(channel === 'v2' ? { title: profile.productName } : {}) }, (plan.closeWait + 90) * 1000);
    step('close', { code: closed.code, out: closed.out });
    if (closed.code !== 0) { plan.marker?.end(); die(`Lattice Aspect was not closed, and nothing was changed: ${said(closed)}`); }
    if (!(await waitUntilDown(port, 15_000))) { plan.marker?.end(); die(`the app closed, but the service on port ${port} still answers: it was started outside the app. Nothing was changed. Stop that service first; the app opens again with: ${helperCommand(plan.opener, { executable: plan.exe })}`); }
  } else say(`Lattice Aspect is not running on port ${port}: it is opened after the install.`);
  plan.phase = 'closed';

  // From here a refusal is thrown, not ended on: the app is closed and has to come back.
  catching = true;
  try {
    await guard();
    await preflightSqliteReturn();
    plan.snap = await snapshot('pre-install');
  } catch (error) {
    // nothing was replaced, so the build that was running is opened again
    console.error(`\nRefused: ${error instanceof Refused ? error.message : `the snapshot stopped on an error (${error.message})`}`);
    if (!live) end(2);
    const back = await openAndWait();
    if (back.up) { say(`Nothing was replaced. Lattice Aspect was opened again and answers on port ${port}; it was down for ${ago(back.up.at - downSince)}.`); end(2); }
    say('', `Nothing was replaced, but Lattice Aspect did not come back: ${back.why}. Nothing more is tried. Where things stand:`, ...standing(plan, false), 'Next:', ...nextSteps(plan));
    end(5);
  }

  const snap = plan.snap, logFile = path.join(snap, 'install.log');
  let delivered, up, rejected, seen, rejectedForUi = false;
  receipts = receiptsFor('install-restart');
  try {
    plan.phase = 'installing';
    const run = async (line, minutes, where = {}) => { plan.running = runLimited(line, { cwd: where.cwd ?? repo, ...(where.env ? { env: where.env } : {}), limitMs: minutes * 60_000, logFile }); const r = await plan.running.done; plan.running = undefined; return r; };
    // built from frozen source in a staging folder, with its stamp (A2); dist is replaced only by a build that finished
    const buildScript = shell ? profile.buildScript : 'build';
    const result = await buildFrozen({ shell, receipts, phase: 'install', run: async (dir, env) => {
      say(`Building (npm run ${buildScript})…`);
      const built = await run(`npm run ${buildScript}`, plan.buildMinutes, { cwd: dir, env });
      step('build', { code: built.code, ...(built.why ? { why: built.why } : {}) });
      return built;
    } }).catch((error) => {
      const why = `the source could not be frozen to build from (${error.message})`;
      receipts.write('failed', { phase: 'install', reason: why.slice(0, 800) });
      return { failed: why };
    });
    if (result.failed) rejected = result.failed;
    if (!rejected && shell && canonicalTarget) {
      const releaseDir = releaseDirForChannel();
      const setup = findSetupIn(releaseDir);
      if (!setup) rejected = 'no installer was produced';
      else {
        try {
          assertSafeReleaseTarget({ command: 'install', channel, channelExplicit, shell: true, invokerCheckout, checkout, repoDir: repo, installDir: installed, port, gatewayPort: plan.gatewayPort, dataDir: data, backupsDir: backups, appExe: plan.exe, setupFileName: setup });
          plan.shell = true;
          const installerCmd = `"${path.join(releaseDir, setup)}" /S`;
          const set = await run(installerCmd, 10);
          step('installer', { code: set.code, ...(set.why ? { why: set.why } : {}) });
          if (!set.ok) rejected = `the installer ${set.why}`;
        } catch (error) {
          rejected = error.message;
        }
      }
    }
    if (!rejected) {
      delivered = { at: new Date().toISOString(), ...identity(), attemptId: receipts.attemptId };
      fs.writeFileSync(path.join(snap, 'delivered.json'), JSON.stringify(delivered, null, 1));
      const opened = await openAndWait({ phase: 'install' });
      seen = opened.seen;
      if (opened.up) up = opened.up;
      else {
        rejected = `it was installed, but ${opened.why}`;
        rejectedForUi = Boolean(opened.uiFailed);
      }
    }
  } catch (error) {
    rejected = error instanceof Refused ? error.message : `the install stopped on an error (${error.message})`;
    receipts.write('failed', { phase: 'install', reason: rejected.slice(0, 800) });
  }

  if (!rejected) {
    plan.marker?.end();
    // the gateway's answer must come from a check made once the service was back (within the health poll's second)
    const gateway = await gatewayAfter(gatewayWas, up.at - 1000);
    keepRecord('installed', { after: delivered, gateway: gateway.text, identity: { expected: delivered.buildId, observed: seen?.observed, verdict: seen?.identity } });
    say('', 'Installed and restarted.',
      `  build before: ${short(plan.was.dist)} (outbox schema ${plan.was.orchSchema}, access contract ${plan.was.accessContract})`,
      `  build after:  ${short(delivered.dist)} (outbox schema ${delivered.orchSchema}, access contract ${delivered.accessContract})`,
      `  build identity: ${identityLine(seen)}`,
      `  rollback point: ${snap}`,
      `    node scripts/release.mjs rollback --to "${snap}" --dry-run`,
      `  the app: ${live ? `down for ${ago(up.at - downSince)}` : 'it was not running before'}; it answers /api/health on port ${port}, ${ago(up.ms)} after it was opened`,
      ...(up.ui ? [`  ui: ${formatUiEvidence(up.ui)}`] : []),
      `  the gateway: ${gateway.text}`);
    end(gateway.ok ? 0 : 3);
  }

  // The automatic return to the last good build. Each step once; a failure here stops and says where things stand.
  plan.phase = 'returning';
  try { plan.marker?.renew(); } catch { /* the marker it wrote still counts until its expiry */ }
  const rejectedBuild = distNow();
  say('', `The new build is rejected: ${rejected}.`, 'Returning to the last good build…');
  let stuck;
  try {
    if (plan.openedAt) {
      // Whatever of it started is closed first. While it has a main window it is asked the graceful way (-Force: its
      // service may not answer). What is left has no window to ask, an error dialog or a start that never finished; it
      // is ended by PID, and only what was started since this command opened the app, with nothing listening on the port.
      const openedAt = plan.openedAt;
      const closed = await runHelper(plan.closer, { port, executable: plan.exe, waitSeconds: plan.closeWait, force: true, ...(channel === 'v2' ? { title: profile.productName } : {}) }, (plan.closeWait + 90) * 1000);
      step('close-rejected', { code: closed.code, out: closed.out });
      if (closed.code !== 0) throw new Refused(`the rejected build's app did not close (${said(closed)})`);
      let endedLeftover = false;
      if (closed.result?.result === 'not-running' && rejectedForUi && !(await waitUntilDown(port, 1_000))) {
        // Rejected because it has no visible window or tray icon to ask: end only processes started since openedAt
        // from this executable that strictly own port (H2).
        const leftListening = await runHelper(plan.closer, { port, executable: plan.exe, waitSeconds: 30, leftover: true, allowListening: true, startedAfter: openedAt }, 90_000);
        step('end-leftover', { code: leftListening.code, out: leftListening.out });
        endedLeftover = true;
        if (leftListening.code !== 0) throw new Refused(`what the rejected build started is still there (${said(leftListening)})`);
      }
      if (!(await waitUntilDown(port, 15_000))) throw new Refused(`the rejected build's service still answers on port ${port} after its app was asked to quit`);
      if (!endedLeftover) {
        const left = await runHelper(plan.closer, { port, executable: plan.exe, waitSeconds: 30, leftover: true, startedAfter: openedAt }, 90_000);
        step('end-leftover', { code: left.code, out: left.out });
        if (left.code !== 0) throw new Refused(`what the rejected build started is still there (${said(left)})`);
      }
    }
    plan.phase = 'rolling-back';
    // a build that failed early may have removed dist: rollback() moves what is there aside, so there is something
    fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
    plan.point = await rollback(snap, { downgrade: false, dry: false, receipts, phase: 'rollback' });
    plan.rolledBack = true;
    // its health and, when it carries a manifest, its exact identity; a build from before manifests comes back on its health
    // alone, with its identity said to be unknown (A2)
    const back = await openAndWait({ phase: 'rollback' });
    seen = back.seen;
    if (!back.up) throw new Refused(`the last good build is back in dist, but ${back.why}`);
    up = back.up;
  } catch (error) { stuck = error instanceof Refused ? error.message : `it stopped on an error (${error.message})`; }

  if (!stuck) {
    plan.marker?.end();
    // looked at, never restarted here: its source is the new code, and the build now back is the last good one
    const now = distNow(), gateway = await gatewayAfter(gatewayWas, up.at - 1000, { restart: false });
    keepRecord('rejected', { rejected, rejectedBuild, restorePoint: plan.point, sameAsBefore: now === plan.was.dist, gateway: gateway.text, identity: { observed: seen?.observed, verdict: seen?.identity } });
    say('', 'The new build was rejected, and the last good build is back and healthy.',
      `  why: ${rejected}`,
      `  build before, and now: ${short(plan.was.dist)}${now === plan.was.dist ? '' : `. BUT dist now reads ${short(now)}, which is not that build: look at ${snap}`}`,
      `  its identity: ${identityLine(seen)}`,
      `  rejected build: ${short(rejectedBuild)}, kept in ${path.join(plan.point, 'dist')}`,
      `  the app: ${live ? `down for ${ago(up.at - downSince)}` : 'it was not running before'}; it answers /api/health on port ${port} again`,
      `  the gateway: ${gateway.text}`,
      `  its logs: the build's output is in ${logFile}; every step of this attempt, with what the helpers said, is in ${path.join(snap, 'restart.json')}. The app keeps no log of its own start: what it showed was in its window.`,
      `  to look at the rejected build again, with Lattice Aspect closed: node scripts/release.mjs restore --from "${plan.point}"${copyFlags()}`,
      ...(plan.shell ? [`  the desktop shell was replaced and stays: the earlier one is "${path.join(snap, 'installed')}\\${profile.artifactPrefix}-*.exe" /S, with Lattice Aspect closed`] : []));
    end(4);
  }
  const answering = !!(await healthOf(port));
  if (receipts.written.at(-1)?.stage !== 'failed') receipts.write('failed', { phase: 'rollback', reason: `the return to the last good build did not finish: ${stuck}`.slice(0, 800) });
  keepRecord('stopped', { rejected, rejectedBuild, stuck, restorePoint: plan.point });
  say('', `The new build was rejected (${rejected}), and the return to the last good build did not finish: ${stuck}.`, 'Nothing more is tried. Where things stand:', ...standing(plan, answering), 'Next:', ...nextSteps(plan));
  end(5);
}

const FENCE = (at) => `Fenced by the Lattice Aspect rollback tool (${at}): this agent was set up with Project Restricted access, which this older build cannot enforce; it would run it with Standard Local access, able to read beyond its folder. It stays unavailable here. Restore the newer build (scripts/release.mjs restore) to use it as configured. Recording a scoped exit attestation for this record lets this older build run it with broader access: do that only if you mean to.`;

/**
 * Returns the restore point it made (nothing on a dry run). install --restart calls it with both choices off, whatever the
 * command line says, and with its own attempt's receipts; by hand it is an attempt of its own (A2).
 *
 * Before anything changes, the data's compatibility with the target build is decided here, never left to that build
 * (A2, build-identity.mjs rollbackCompat): each data/<store>/schema.json against the target's manifest's dataSchemas. An
 * incompatible target is refused with nothing changed: no data is rewritten, discarded or restored to force it, and
 * --downgrade-data does not get past it.
 */
async function rollback(to, { downgrade = flag('downgrade-data'), dry = flag('dry-run'), receipts, phase } = {}) {
  if (!to || !fs.existsSync(to)) die('--to must name a snapshot folder.');
  const source = ['dist-before', 'dist'].map(d => path.join(to, d)).find(d => fs.existsSync(path.join(d, 'server')));
  if (!source) die(`${to} holds no build (dist-before).`);
  const accepted = new Set((opt('accept-standard', '') ?? '').split(',').map(s => s.trim()).filter(Boolean));
  const targetRead = readManifest(path.join(source, MANIFEST_FILE)), targetExpected = expectedOf(targetRead.manifest, targetRead.problem);
  const states = readSchemaStates(data), compat = rollbackCompat(states, targetRead.manifest);
  if (!compat.ok) {
    const lines = compat.problems.map((p) => `  - ${p}`).join('\n');
    if (!dry) {
      // recorded without making anything in the data folder (not even its instance file): a refusal changes nothing there
      (receipts ?? receiptsFor('rollback', false)).write('failed', { ...(phase ? { phase } : {}), expected: targetExpected, snapshot: path.basename(to), reason: `refused before anything changed: ${compat.problems.join(' ')}`.slice(0, 800) });
      die(`the build in ${to} cannot read this data, so nothing was changed:\n${lines}\nNo data is rewritten, discarded or restored to make a rollback fit. Roll back to a build that reads these stores, or stay on this one.`);
    }
    say(`A rollback to the build in ${to} would be refused: it cannot read this data.`, lines);
  }
  const stateFile = path.join(data, 'orchestration', 'state.json'), custodyFile = path.join(data, 'orchestration', 'custody.json');
  const state = readJson(stateFile);
  const sqliteAuth = agentsSqliteAuthorityState(data, state);
  if (downgrade && sqliteAuth.active) {
    const refusal = `SQLite agent authority is active; refusing to strip the SQLite authority fence with --downgrade-data. Any conversion requires separate authorization and the corrected verified exporter (scripts/export-agents-json.mjs), or an authorized restore of the pre-cutover snapshot. Nothing was changed.`;
    if (!dry) die(refusal);
    say('', `A rollback with --downgrade-data would be refused: ${refusal}`);
    return;
  }
  if (!dry) await guard();
  const check = compat.ok && !downgrade ? sqliteBuildReturn(source, targetRead.manifest, states, state) : {};
  if (check.problem) {
    if (!dry) die(check.problem);
    say('', 'Rollback would be refused. ' + check.problem);
    return;
  }
  if (check.warning) say('', 'Warning. ' + check.warning);
  const target = check.actual ?? { ...buildCompat(source), ...(readJson(path.join(to, 'compat.json')) ?? {}) };
  const ledger = dry ? undefined : (receipts ?? receiptsFor('rollback'));
  // The frozen JSON has a deliberately higher schema. A build that follows the cutover reads SQLite.
  const sessions = check.sessions ?? state?.managed?.sessions ?? [];
  const dataSchema = check.schema ?? state?.schemaVersion ?? 0;
  const widened = sessions.filter(s => s.config?.access === 'restricted' && (target.accessContract ?? 0) < 1);
  const narrowed = sessions.filter(s => s.config?.tools?.length && (target.accessContract ?? 0) === 1);
  // Permissions chosen under a newer contract (3: network, destinations, roles, approvals, extra locations) are refused by
  // an older build as a whole: those agents stay unavailable there, never run with less confinement.
  const newer = sessions.filter(s => (s.config?.accessContract ?? 0) > (target.accessContract ?? 0) && (target.accessContract ?? 0) >= 1);
  const fenced = downgrade ? widened.filter(s => !accepted.has(s.id)) : [];
  say(`Roll back ${repo} to the build in ${to}`, `  target build: outbox schema ${target.orchSchema}, access contract ${target.accessContract}, identity ${targetRead.manifest ? shortId(targetRead.manifest.buildId) : `not known (${targetExpected.reason})`}`, `  current data: outbox schema ${dataSchema}, ${sessions.length} managed sessions`, ...compat.fine.map((f) => `  data it reads: ${f}`));
  if (!sqliteAuth.active && dataSchema > (target.orchSchema ?? 0) && !downgrade) say('', `The older build reads outbox schema ${target.orchSchema}; this data is schema ${dataSchema}. It will leave the data untouched and keep orchestration`, '(all managed execution) OFF: no agent can run there, and nothing is widened. Histories stay readable.', `To run agents in that build, rerun with --downgrade-data${widened.length ? ' (restricted agents are fenced unless named with --accept-standard)' : ''}.`);
  if (widened.length) say('', `${widened.length} agent(s) were set up with Project Restricted, which the older build cannot enforce (it would run them with Standard Local):`, ...widened.map(s => `  ${s.id}  ${s.title}${downgrade ? (accepted.has(s.id) ? '  → ACCEPTED to run with Standard Local (your explicit decision)' : '  → fenced: cannot run there') : '  → cannot run there (orchestration off)'}`));
  if (narrowed.length) say('', `${narrowed.length} agent(s) have development tools the older build does not know; it runs them project-only (narrower):`, ...narrowed.map(s => `  ${s.id}  ${s.title}`));
  if (newer.length) say('', `${newer.length} agent(s) have permissions chosen under access contract ${Math.max(...newer.map(s => s.config.accessContract))}; the older build (contract ${target.accessContract}) refuses to run them and says why:`, ...newer.map(s => `  ${s.id}  ${s.title}`));
  if (dry) { say('', `Dry run: nothing was changed.${compat.ok ? '' : ' The rollback itself would be refused (above).'}`); return; }
  const at = new Date().toISOString(), point = path.join(backups, `${stamp()}-${crypto.randomBytes(4).toString('hex')}-rollback-restore-point`);
  backupsRoot(); fs.mkdirSync(point); protect(point);
  const replaced = distManifest(path.join(repo, 'dist')), recordFile = path.join(point, 'rollback.json');
  const record = { at, repo, data, to, target, dataSchemaBefore: dataSchema, ...(check.warning ? { warning: check.warning } : {}), downgraded: false, fences: [], accepted: [...accepted], preservedConfigs: Object.fromEntries(sessions.filter(s => s.config?.access).map(s => [s.id, { access: s.config.access, ...(s.config.tools ? { tools: s.config.tools } : {}), ...(s.config.accessContract !== undefined ? { accessContract: s.config.accessContract } : {}) }])) };
  for (const f of [stateFile, custodyFile]) if (fs.existsSync(f)) fs.copyFileSync(f, path.join(point, path.basename(f)));
  const expected = path.basename(source) === 'dist-before' ? readJson(path.join(to, 'compat.json'))?.dist : undefined;
  swapBuild({ source, point, saved: path.join(point, 'dist'), expected, beforeMove: digest => {
    record.replacedHash = digest;
    writeAtomic(recordFile, JSON.stringify(record, null, 1));
    say('Restore point prepared at ' + point);
  } });
  const reason = [replaced && `the build replaced, ${shortId(replaced.buildId)}, is kept in the restore point`, check.warning].filter(Boolean).join('. ');
  ledger?.write('rolled-back', { ...(phase ? { phase } : {}), expected: targetExpected, snapshot: path.basename(to), restorePoint: path.basename(point), ...(reason ? { reason } : {}) });
  if (downgrade && dataSchema > (target.orchSchema ?? 0)) {
    if (agentsSqliteAuthorityState(data, state).active) {
      die(`SQLite agent authority is active; refusing to strip the SQLite authority fence with --downgrade-data. Any conversion requires separate authorization and the corrected verified exporter (scripts/export-agents-json.mjs), or an authorized restore of the pre-cutover snapshot.`);
    }
    // Prepare the restrictions before exposing a schema the earlier build accepts.
    const custody = readJson(custodyFile) ?? { version: 1, records: [] };
    for (const s of fenced) {
      const prior = custody.records.find(r => r.sessionId === s.id);
      const fence = prior
        ? { ...prior, state: 'cleanup-pending', descendants: prior.submitted ? 'unresolved' : 'not-submitted', revision: prior.revision + 1, updatedAt: at, detail: FENCE(at), rollbackFence: { at } }
        : { version: 1, sessionId: s.id, actionId: `rollback-fence-${s.id.slice(0, 12)}`, provider: s.provider, ...(s.binding?.nativeId ? { nativeId: s.binding.nativeId } : {}), cwd: s.cwd, access: s.config?.policy === 'workspace' ? 'write' : 'read', generation: crypto.randomUUID(), revision: 1, createdAt: at, updatedAt: at, submitted: false, state: 'cleanup-pending', processes: [], descendants: 'not-submitted', detail: FENCE(at), rollbackFence: { at } };
      custody.records = custody.records.filter(r => r.sessionId !== s.id).concat(fence);
      record.fences.push({ sessionId: s.id, title: s.title, original: prior ?? null, fence });
    }
    // An older reader must never see a lowered schema until every required restriction is in place.
    const stateText = JSON.stringify({ ...state, schemaVersion: target.orchSchema }), custodyText = JSON.stringify(custody);
    record.downgraded = true;
    record.stateAfter = crypto.createHash('sha256').update(stateText).digest('hex');
    record.custodyAfter = crypto.createHash('sha256').update(custodyText).digest('hex');
    record.stateBefore = sha(path.join(point, 'state.json'));
    record.hadCustody = fs.existsSync(custodyFile);
    if (record.hadCustody) record.custodyBefore = sha(path.join(point, 'custody.json'));
    writeAtomic(recordFile, JSON.stringify(record, null, 1));
    writeAtomic(custodyFile, custodyText);
    writeAtomic(stateFile, stateText);
  }
  const asar = path.join(to, 'installed', 'app.asar'), current = path.join(installed, 'resources', 'app.asar');
  if (canonicalTarget && fs.existsSync(asar) && fs.existsSync(current) && sha(asar) !== sha(current)) say('', `The snapshot's shell differs from the installed one: run "${path.join(to, 'installed')}\\${profile.artifactPrefix}-*.exe" /S with Lattice Aspect closed.`);
  say('', `Rolled back. Restore point: ${point}`, `Return with: node scripts/release.mjs restore --from "${point}"${opt('repo') ? ` --repo "${repo}"` : ''}${opt('data') ? ` --data "${data}"` : ''}`);
  sayGatewayMismatch();
  return point;
}

async function restore(from) {
  const record = readJson(path.join(from ?? '', 'rollback.json'));
  if (!record) die('--from must name a restore point (it holds rollback.json).');
  if (path.resolve(record.repo).toLowerCase() !== repo.toLowerCase() || path.resolve(record.data).toLowerCase() !== data.toLowerCase()) die('this restore point belongs to another app or data folder (pass the same --repo/--data).');
  await guard({ ownFence: (r) => (record.fences ?? []).some(f => f.sessionId === r.sessionId && r.rollbackFence?.at === f.fence.rollbackFence.at) });
  const report = [];
  const live = path.join(repo, 'dist'), saved = path.join(from, 'dist');
  // The build can be back before the final access restoration. Resume that step only for the
  // exact build we just put back, while the pre-written restore record still says it is pending.
  const resume = record.downgraded && record.restorePending === true && !fs.existsSync(saved)
    && record.replacedHash && buildDigest(live, buildFiles(live)) === record.replacedHash;
  const source = resume ? live : saved;
  if (!resume) buildFiles(source);
  const manifest = distManifest(source), states = readSchemaStates(data);
  const compat = rollbackCompat(states, manifest);
  if (!compat.ok) die('The restore build cannot read this data. ' + compat.problems.join(' '));
  const current = readJson(path.join(data, 'orchestration', 'state.json'));
  if (record.downgraded && agentsSqliteAuthorityState(data, current).active) {
    die('SQLite agent authority is active. Refusing a restore that would replace legacy state or custody.');
  }
  if (record.downgraded && record.stateBefore) {
    for (const [name, digest] of [['state.json', record.stateBefore], ['custody.json', record.custodyBefore]]) {
      const saved = path.join(from, name);
      if (digest && (!fs.lstatSync(saved, { throwIfNoEntry: false })?.isFile() || sha(saved) !== digest)) die('The saved ' + name + ' has changed. Nothing was restored.');
    }
  }
  const check = sqliteBuildReturn(source, manifest, states, current);
  if (check.problem) die(check.problem);
  if (check.warning) report.push(check.warning);
  const rolled = path.join(from, `dist-rolled-back-${stamp()}-${crypto.randomBytes(4).toString('hex')}`), hadBuild = fs.existsSync(path.join(repo, 'dist'));
  if (!resume) {
    swapBuild({ source, point: from, saved: rolled, expected: record.replacedHash, restore: true, beforeMove: () => {
      if (record.downgraded && record.replacedHash) {
        record.restorePending = true;
        writeAtomic(path.join(from, 'rollback.json'), JSON.stringify(record, null, 1));
      }
    } });
    report.push(hadBuild ? `build restored; the older build is kept in ${rolled}` : 'build restored after an interrupted swap');
  } else report.push('build already restored before the interruption, resuming access restoration');
  // the build put back, as an attempt of its own (A2): delivered, not confirmed (restore opens no app)
  const back = readManifest(path.join(repo, 'dist', MANIFEST_FILE));
  receiptsFor('restore').write('install-delivered', { expected: expectedOf(back.manifest, back.problem), observed: { artifactSha256: distFingerprint(path.join(repo, 'dist')) }, restorePoint: path.basename(from), ...(check.warning ? { reason: check.warning } : {}) });
  const stateFile = path.join(data, 'orchestration', 'state.json'), custodyFile = path.join(data, 'orchestration', 'custody.json');
  if (record.downgraded) {
    // A stopped downgrade may have written only its fences. Preserve work made in the older build.
    const unchanged = fs.existsSync(stateFile) && [record.stateBefore, record.stateAfter].includes(sha(stateFile));
    const originalCustody = record.hadCustody === false ? !fs.existsSync(custodyFile)
      : record.custodyBefore && fs.existsSync(custodyFile) && sha(custodyFile) === record.custodyBefore;
    if (originalCustody && fs.existsSync(stateFile) && sha(stateFile) === record.stateBefore) {
      report.push('data: original state and custody are already in place');
    } else if (unchanged && fs.existsSync(custodyFile) && sha(custodyFile) === record.custodyAfter) {
      writeAtomic(stateFile, fs.readFileSync(path.join(from, 'state.json')));
      if (record.hadCustody === false) fs.unlinkSync(custodyFile);
      else writeAtomic(custodyFile, fs.readFileSync(path.join(from, 'custody.json')));
      report.push('data: the older build did not change it; original state and custody restored exactly');
    } else {
      // The older build wrote its own state: keep its work, give each agent back its original access (never wider than
      // chosen), and lift only the fences it left untouched. A fence you attested there stays your decision.
      const state = readJson(stateFile), custody = readJson(custodyFile) ?? { version: 1, records: [] };
      for (const s of state?.managed?.sessions ?? []) {
        const original = record.preservedConfigs?.[s.id]; if (!original) continue;
        const before = JSON.stringify({ a: s.config.access, t: s.config.tools, c: s.config.accessContract });
        s.config = { ...s.config, access: original.access, ...(original.tools ? { tools: original.tools } : {}), ...(original.accessContract !== undefined ? { accessContract: original.accessContract } : {}) };
        if (!original.tools) delete s.config.tools;
        if (JSON.stringify({ a: s.config.access, t: s.config.tools, c: s.config.accessContract }) !== before) report.push(`access restored for ${s.title} (${s.id.slice(0, 8)})`);
      }
      for (const f of record.fences ?? []) {
        const now = custody.records.find(r => r.sessionId === f.sessionId);
        if (!now) continue;
        if (now.rollbackFence?.at === f.fence.rollbackFence.at && now.revision === f.fence.revision && now.state === 'cleanup-pending') {
          custody.records = custody.records.filter(r => r !== now).concat(f.original ? [f.original] : []);
          report.push(`fence lifted for ${f.title}`);
        } else report.push(`${f.title}: its fence was changed in the older build (state ${now.state}); left as it is`);
      }
      writeAtomic(stateFile, JSON.stringify(state)); writeAtomic(custodyFile, JSON.stringify(custody));
    }
  }
  if (record.restorePending) {
    delete record.restorePending;
    writeAtomic(path.join(from, 'rollback.json'), JSON.stringify(record, null, 1));
  }
  fs.writeFileSync(path.join(from, `restore-${stamp()}.json`), JSON.stringify({ at: new Date().toISOString(), report }, null, 1));
  say('Restored.', ...report.map(r => `  ${r}`));
  sayGatewayMismatch();
}

/**
 * prune (upgrade plan 1.6): which automatic pre-install snapshots can go. Without --apply it is a dry run: it lists what
 * it would delete and what it keeps, each with why, and deletes nothing. With --apply it takes the exclusive lease (no
 * install or full check runs beside it), plans again, and deletes exactly what that plan lists, each folder checked once
 * more first. A --pin that names no snapshot stops an --apply before anything is deleted: it is most likely a typing error.
 */
async function prune() {
  const keep = Number(opt('keep', '10')), apply = flag('apply');
  if (!Number.isInteger(keep) || keep < 1 || keep > 10_000) die('--keep must be a whole number of snapshots to keep, 1 or more. Nothing was deleted.');
  const pins = (opt('pin', '') ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const wait = Number(opt('lease-wait', '30'));
  const lease = apply ? await holdForScript({ class: 'exclusive', label: 'prune install snapshots', command: `node scripts/release.mjs ${argv.join(' ')}`, cwd: repo, waitMs: (Number.isFinite(wait) && wait >= 0 ? Math.min(240, wait) : 30) * 60_000, say }) : undefined;
  const refuse = (message) => { lease?.release(); die(message); };
  const plan = prunePlan({ backups, repo, keep, pins, currentDist: distFingerprint(path.join(repo, 'dist')) });
  if (plan.missing) refuse(`${plan.missing} Nothing was deleted.`);
  const t = plan.totals, size = (s) => (s.measured ? formatBytes(s.bytes) : 'not measured').padStart(8);
  say(`Snapshots in ${plan.backups}: ${t.snapshots} (${t.automatic} automatic install snapshots, ${t.named} named), ${formatBytes(t.bytes)}.`,
    ...(plan.other.length ? [`  ${plan.other.length} other entr${plan.other.length === 1 ? 'y is' : 'ies are'} not snapshots and ${plan.other.length === 1 ? 'is' : 'are'} never touched (${formatBytes(t.otherBytes)}): ${plan.other.slice(0, 6).map(o => o.name).join(', ')}${plan.other.length > 6 ? ', …' : ''}`] : []),
    `  Named snapshots are always kept: ${t.named}.`);
  const kept = plan.snapshots.filter(s => s.auto && s.keep), going = plan.snapshots.filter(s => !s.keep);
  say('', `Automatic snapshots kept: ${kept.length}`, ...kept.map(s => `  ${s.name}  ${size(s)}  ${s.reasons.join('; ')}`));
  say('', `${apply ? 'To delete' : 'Would delete'}: ${going.length} (${formatBytes(t.deleteBytes)})`, ...going.map(s => `  ${s.name}  ${size(s)}`));
  if (plan.unknownPins.length) {
    say('', `--pin names no snapshot in ${plan.backups}: ${plan.unknownPins.join(', ')}`);
    if (apply) refuse('a --pin names no snapshot, so nothing was deleted. Check the name and run it again.');
  }
  if (!apply) {
    say('', 'Dry run: nothing was deleted.', ...(going.length ? [`To delete these ${going.length}: node scripts/release.mjs prune --keep ${keep}${pins.length ? ` --pin ${pins.join(',')}` : ''}${copyFlags()} --apply`, 'To keep one of them for good: node scripts/release.mjs pin <its name>'] : []));
    return;
  }
  if (!going.length) { lease.release(); say('', 'Nothing to delete.'); return; }
  say('', 'Deleting…');
  const done = applyPrune(plan, { say });
  lease.release();
  say('', `Deleted ${done.deleted.length} snapshot${done.deleted.length === 1 ? '' : 's'}, ${formatBytes(done.bytes)}.${done.left.length ? ` ${done.left.length} left in place, each with why above.` : ''}`, `A record is in ${path.join(plan.backups, 'prune-log.jsonl')}.`);
  if (done.left.length) process.exit(1);
}

function pin() {
  const named = argv[1] && !argv[1].startsWith('--') ? argv[1] : opt('snapshot');
  let file;
  try { file = pinSnapshot({ backups, snapshot: named, note: opt('note') }); } catch (error) { die(`${error.message} Nothing was written.`); }
  say(`Pinned: ${path.dirname(file)}`, '  No prune deletes it while it holds pinned.json. To let it go again, delete that file.');
}

if (command === 'status') await status();
else if (command === 'snapshot') { guardReleaseTarget('snapshot'); await snapshot(opt('label'), flag('source-only')); }
else if (command === 'install') {
  if (flag('preserve-hosts') && flag('no-preserve-hosts')) die('Cannot combine --preserve-hosts and --no-preserve-hosts. Nothing was changed.');
  if (flag('preserve-hosts')) die(PRESERVE_HOSTS_INSTALL_REFUSAL);
  guardReleaseTarget('install', { shell: flag('shell') });
  await install(flag('shell'));
}
else if (command === 'rollback') { guardReleaseTarget('rollback'); await rollback(opt('to') && path.resolve(opt('to'))); }
else if (command === 'restore') { guardReleaseTarget('restore'); await restore(opt('from') && path.resolve(opt('from'))); }
else if (command === 'prune') { guardReleaseTarget('prune'); await prune(); }
else if (command === 'pin') { guardReleaseTarget('pin'); pin(); }
else say('Usage: node scripts/release.mjs status | snapshot --label <name> [--source-only] | install [--channel v1|v2] [--shell] [--restart] [--lease-wait <minutes>] | rollback --to <snapshot> [--downgrade-data [--accept-standard <ids>]] [--dry-run] | restore --from <restore point> | prune [--keep 10] [--pin <snapshots>] [--apply] | pin <snapshot> [--note <why>]', '  common: [--channel v1|v2] [--install-dir <folder>] [--repo <app>] [--data <data>] [--port <port>] [--backups <folder>] [--no-shell]', '  install --restart closes the app, installs, opens it again and waits for it; a build that does not come up is rolled back (docs/UPGRADE-ROLLBACK.md).', '  prune lists the automatic install snapshots it would delete and deletes nothing unless --apply is given.');
