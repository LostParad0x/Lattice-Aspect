import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CHANNEL_MANIFEST_FILE, assertV2IsolatedPath, channelProfile, detectCheckoutInfo, normalizeInstallChannel, resolveInstallChannel, samePath } from '../scripts/install-channel.mjs';

export const BROKER_PROVENANCE_STAMP_VERSION = 1;
export const NATIVE_BIN_MANIFEST_VERSION = 2;

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const toPosix = (rel) => rel.replace(/\\/g, '/');
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function brokerBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'lattice-process-broker.exe' : 'lattice-process-broker';
}

export function brokerProvenanceStampPath(brokerPath) {
  return `${brokerPath}.provenance.json`;
}

export function detectGitHead(root) {
  try {
    const out = execFileSync('git', ['-C', root, 'rev-parse', '--verify', '-q', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      windowsHide: true,
    }).trim();
    return /^[0-9a-f]{40,64}$/i.test(out) ? out.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function detectRustcVersion({ exec = execFileSync } = {}) {
  try {
    const out = String(exec('rustc', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      windowsHide: true,
    })).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Computes deterministic SHA-256 provenance over native/lattice-process-broker (Cargo.toml, Cargo.lock, src/**\/*.rs).
 */
export function computeBrokerSourceProvenance(root) {
  const brokerDir = path.join(root, 'native', 'lattice-process-broker');
  const cargoTomlPath = path.join(brokerDir, 'Cargo.toml');
  const cargoLockPath = path.join(brokerDir, 'Cargo.lock');
  const srcDir = path.join(brokerDir, 'src');
  const cargoLockSha256 = fs.existsSync(cargoLockPath) && fs.statSync(cargoLockPath).isFile()
    ? sha256Hex(fs.readFileSync(cargoLockPath))
    : null;

  const relFiles = [];
  if (fs.existsSync(cargoTomlPath) && fs.statSync(cargoTomlPath).isFile()) relFiles.push('Cargo.toml');
  if (cargoLockSha256) relFiles.push('Cargo.lock');

  const walkRs = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkRs(full);
      else if (entry.isFile() && entry.name.endsWith('.rs')) relFiles.push(toPosix(path.relative(brokerDir, full)));
    }
  };
  if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) walkRs(srcDir);

  relFiles.sort(byCodeUnit);
  const hasAllRequired = relFiles.includes('Cargo.toml') && relFiles.includes('Cargo.lock') && relFiles.some((f) => f.startsWith('src/') && f.endsWith('.rs'));
  if (!hasAllRequired) {
    return {
      brokerDir,
      cargoTomlPath,
      cargoLockPath,
      cargoLockSha256,
      brokerSourcesSha256: null,
      sourceFiles: relFiles,
      newestSourceMtimeMs: 0,
    };
  }

  let newestSourceMtimeMs = 0;
  const lines = [];
  for (const rel of relFiles) {
    const abs = path.join(brokerDir, rel);
    const stat = fs.statSync(abs);
    if (stat.mtimeMs > newestSourceMtimeMs) newestSourceMtimeMs = stat.mtimeMs;
    lines.push(`${rel}=${sha256Hex(fs.readFileSync(abs))}`);
  }
  return {
    brokerDir,
    cargoTomlPath,
    cargoLockPath,
    cargoLockSha256,
    brokerSourcesSha256: sha256Hex(lines.join('\n')),
    sourceFiles: relFiles,
    newestSourceMtimeMs,
  };
}

// The broker is a standalone Windows executable. Validate the image before trusting a
// matching digest: arbitrary bytes and an equally arbitrary stamp can agree perfectly.
function brokerImageProblem(bytes, arch) {
  const machine = { x64: 0x8664, ia32: 0x14c, arm64: 0xaa64 }[arch];
  if (!machine || bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return 'missing DOS header or unsupported architecture';
  const pe = bytes.readUInt32LE(60);
  if (pe < 64 || pe + 24 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550) return 'invalid PE signature';
  if (bytes.readUInt16LE(pe + 4) !== machine) return 'PE machine does not match target architecture';
  const sections = bytes.readUInt16LE(pe + 6), optionalSize = bytes.readUInt16LE(pe + 20);
  const flags = bytes.readUInt16LE(pe + 22), optional = pe + 24, table = optional + optionalSize;
  if (!(flags & 2) || (flags & 0x2000)) return 'expected an executable image, not a DLL';
  if (!sections || sections > 96 || table + sections * 40 > bytes.length) return 'invalid PE section table';
  const x86 = arch === 'ia32';
  if (optionalSize < (x86 ? 96 : 112) || bytes.readUInt16LE(optional) !== (x86 ? 0x10b : 0x20b)) return 'invalid PE optional header';
  const entry = bytes.readUInt32LE(optional + 16), image = bytes.readUInt32LE(optional + 56), headers = bytes.readUInt32LE(optional + 60);
  if (!entry || entry >= image || headers < table + sections * 40 || headers > bytes.length) return 'invalid PE image dimensions';
  let executableEntry = false;
  for (let i = 0; i < sections; i++) {
    const section = table + i * 40, address = bytes.readUInt32LE(section + 12);
    const size = bytes.readUInt32LE(section + 16), offset = bytes.readUInt32LE(section + 20);
    if (size && (offset < headers || offset + size > bytes.length)) return 'invalid or truncated PE section';
    if ((bytes.readUInt32LE(section + 36) & 0x20000000) && entry >= address && entry - address < size) executableEntry = true;
  }
  return executableEntry ? undefined : 'no file-backed executable entry point';
}

/**
 * The DLLs a Windows program names in its import table, lower-cased; empty when it has none or the table cannot be read.
 * The caller has checked the image first (brokerImageProblem).
 */
export function windowsImports(bytes) {
  try {
    const pe = bytes.readUInt32LE(60), sections = bytes.readUInt16LE(pe + 6), optionalSize = bytes.readUInt16LE(pe + 20), optional = pe + 24;
    const directories = optional + (bytes.readUInt16LE(optional) === 0x20b ? 112 : 96), table = optional + optionalSize;
    if (directories + 16 > table) return [];
    const at = rva => {
      for (let i = 0; i < sections; i++) {
        const s = table + i * 40, address = bytes.readUInt32LE(s + 12), size = bytes.readUInt32LE(s + 16);
        if (rva >= address && rva < address + size) return rva - address + bytes.readUInt32LE(s + 20);
      }
      return -1;
    };
    const first = bytes.readUInt32LE(directories + 8), names = [];
    for (let entry = first ? at(first) : -1; entry >= 0 && names.length < 512; entry += 20) {
      const name = bytes.readUInt32LE(entry + 12);
      if (!name) break;
      const start = at(name), end = bytes.indexOf(0, start);
      if (start < 0 || end < start) return names;
      names.push(bytes.toString('latin1', start, end).toLowerCase());
    }
    return names;
  } catch { return []; }
}

/** The Microsoft Visual C++ runtime, which a new Windows PC may not have and the installer does not carry (2026-12-23). */
const SEPARATE_RUNTIME = /^(?:vcruntime|msvcp|msvcr|concrt|vcomp)\d+.*\.dll$/;

export function checkBrokerPlatformCompatibility(brokerPath, binaryBytes, { platform = process.platform, arch = process.arch, stamp } = {}) {
  const reasons = [];
  if (platform !== 'win32' || path.basename(brokerPath).toLowerCase() !== brokerBinaryName(platform)) {
    reasons.push('wrong platform or file name for the Windows process broker');
  } else {
    const problem = brokerImageProblem(binaryBytes, arch);
    if (problem) reasons.push('invalid Windows broker: ' + problem);
    else {
      const missing = windowsImports(binaryBytes).filter(name => SEPARATE_RUNTIME.test(name));
      if (missing.length) reasons.push('the Windows process broker needs ' + missing.join(', ') + ', which a new PC may not have: build it with node scripts/build-broker.mjs');
    }
  }
  if (stamp && typeof stamp === 'object') {
    if (typeof stamp.platform === 'string' && stamp.platform !== platform) {
      reasons.push(`broker provenance stamp platform "${stamp.platform}" does not match target platform "${platform}"`);
    }
    if (typeof stamp.arch === 'string' && stamp.arch !== arch) {
      reasons.push(`broker provenance stamp arch "${stamp.arch}" does not match target arch "${arch}"`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Writes a deterministic sidecar .provenance.json stamp beside a freshly built broker binary.
 */
export function writeBrokerProvenanceStamp(root, brokerPath, {
  platform = process.platform,
  arch = process.arch,
  gitHead,
  rustcVersion,
  now = new Date(),
} = {}) {
  const sources = computeBrokerSourceProvenance(root);
  if (!sources.cargoLockSha256 || !sources.brokerSourcesSha256) {
    throw new Error(`Cannot stamp broker provenance: native/lattice-process-broker Cargo.toml, Cargo.lock, or src/**/*.rs missing under ${root}`);
  }
  const binaryBytes = fs.readFileSync(brokerPath);
  const stamp = {
    version: BROKER_PROVENANCE_STAMP_VERSION,
    binary: path.basename(brokerPath),
    brokerBinarySha256: sha256Hex(binaryBytes),
    cargoLockSha256: sources.cargoLockSha256,
    brokerSourcesSha256: sources.brokerSourcesSha256,
    platform,
    arch,
    gitHead: gitHead === undefined ? detectGitHead(root) : gitHead,
    rustcVersion: rustcVersion === undefined ? detectRustcVersion() : rustcVersion,
    builtAt: now instanceof Date ? now.toISOString() : String(now),
  };
  const stampPath = brokerProvenanceStampPath(brokerPath);
  fs.writeFileSync(stampPath, JSON.stringify(stamp, null, 2) + '\n');
  return { stampPath, stamp };
}

function readProvenanceStamp(brokerPath) {
  const candidates = [
    brokerProvenanceStampPath(brokerPath),
    path.join(path.dirname(brokerPath), 'lattice-process-broker.provenance.json'),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (parsed && typeof parsed === 'object') return { stampPath: candidate, stamp: parsed, parseError: null };
      return { stampPath: candidate, stamp: null, parseError: 'provenance stamp is not a JSON object' };
    } catch (error) {
      return { stampPath: candidate, stamp: null, parseError: `provenance stamp is invalid JSON (${error?.message ?? 'parse error'})` };
    }
  }
  return { stampPath: null, stamp: null, parseError: null };
}

export function defaultBrokerCandidates(root, { platform = process.platform, env = process.env } = {}) {
  const brokerName = brokerBinaryName(platform);
  return [
    env.LATTICE_PROCESS_BROKER_PATH,
    env.CARGO_TARGET_DIR ? path.resolve(root, env.CARGO_TARGET_DIR, 'release', brokerName) : '',
    path.join(root, 'native', 'lattice-process-broker', 'target', 'release', brokerName),
    platform === 'win32' && !env.CARGO_TARGET_DIR ? path.join('C:\\Temp\\aos-cargo-target', 'release', brokerName) : '',
  ].filter(Boolean);
}

/**
 * Evaluates native broker presence, platform match, and source/Cargo.lock freshness provenance.
 */
export function evaluateNativeBrokerProvenance({
  root,
  brokerCandidates,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  gitHead,
  rustcVersion,
} = {}) {
  const brokerName = brokerBinaryName(platform);
  const sources = computeBrokerSourceProvenance(root);
  const resolvedGitHead = gitHead === undefined ? detectGitHead(root) : gitHead;
  const resolvedRustcVersion = rustcVersion === undefined ? detectRustcVersion() : rustcVersion;
  const candidates = brokerCandidates ?? defaultBrokerCandidates(root, { platform, env });
  const brokerSource = candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) ?? null;

  const staleReasons = [];
  if (!sources.cargoLockSha256) staleReasons.push('native/lattice-process-broker/Cargo.lock is missing');
  if (!sources.brokerSourcesSha256) staleReasons.push('native/lattice-process-broker source tree (Cargo.toml, Cargo.lock, src/**/*.rs) is incomplete');

  if (!brokerSource) {
    staleReasons.push(`native broker binary (${brokerName}) not found in candidate locations`);
    return {
      manifestVersion: NATIVE_BIN_MANIFEST_VERSION,
      brokerPresent: false,
      brokerFresh: false,
      provenanceVerified: false,
      platformMatch: false,
      binary: brokerName,
      brokerSource: null,
      stampPath: null,
      platform,
      arch,
      gitHead: resolvedGitHead,
      cargoLockSha256: sources.cargoLockSha256,
      brokerSourcesSha256: sources.brokerSourcesSha256,
      brokerBinarySha256: null,
      rustcVersion: resolvedRustcVersion,
      staleReasons,
    };
  }

  const binaryBytes = fs.readFileSync(brokerSource);
  const brokerBinarySha256 = sha256Hex(binaryBytes);
  const { stampPath, stamp, parseError } = readProvenanceStamp(brokerSource);
  const platformCheck = checkBrokerPlatformCompatibility(brokerSource, binaryBytes, { platform, arch, stamp });
  if (!platformCheck.ok) staleReasons.push(...platformCheck.reasons);

  if (!stamp) {
    staleReasons.push(parseError ?? `missing .provenance.json stamp beside ${path.basename(brokerSource)} (unverified binary freshness)`);
    const binaryMtimeMs = fs.statSync(brokerSource).mtimeMs;
    if (sources.newestSourceMtimeMs > 0 && binaryMtimeMs < sources.newestSourceMtimeMs) {
      staleReasons.push('broker binary modification time is older than native/lattice-process-broker sources');
    }
  } else {
    if (stamp.version !== BROKER_PROVENANCE_STAMP_VERSION || stamp.binary !== brokerName
      || stamp.platform !== platform || stamp.arch !== arch || typeof stamp.builtAt !== 'string' || !Number.isFinite(Date.parse(stamp.builtAt))) {
      staleReasons.push('incomplete or incompatible broker provenance stamp');
    }
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(stamp.gitHead ?? '') || stamp.gitHead !== resolvedGitHead) {
      staleReasons.push('missing or mismatched broker build revision');
    }
    if (typeof stamp.rustcVersion !== 'string' || !/^rustc \d+\.\d+\.\d+/.test(stamp.rustcVersion)
      || (resolvedRustcVersion && stamp.rustcVersion !== resolvedRustcVersion)) {
      staleReasons.push('missing or mismatched broker Rust toolchain');
    }
    if (!sources.cargoLockSha256 || stamp.cargoLockSha256 !== sources.cargoLockSha256) {
      staleReasons.push(`Cargo.lock SHA-256 mismatch (stamp ${stamp.cargoLockSha256 ?? 'none'} vs current ${sources.cargoLockSha256 ?? 'none'})`);
    }
    if (!sources.brokerSourcesSha256 || stamp.brokerSourcesSha256 !== sources.brokerSourcesSha256) {
      staleReasons.push(`broker sources SHA-256 mismatch (stamp ${stamp.brokerSourcesSha256 ?? 'none'} vs current ${sources.brokerSourcesSha256 ?? 'none'})`);
    }
    if (stamp.brokerBinarySha256 !== brokerBinarySha256) {
      staleReasons.push(`broker binary SHA-256 mismatch with provenance stamp (stamp ${stamp.brokerBinarySha256 ?? 'none'} vs binary ${brokerBinarySha256})`);
    }
  }

  const brokerFresh = staleReasons.length === 0;
  return {
    manifestVersion: NATIVE_BIN_MANIFEST_VERSION,
    brokerPresent: true,
    brokerFresh,
    provenanceVerified: brokerFresh,
    platformMatch: platformCheck.ok,
    binary: brokerName,
    brokerSource,
    stampPath,
    platform,
    arch,
    gitHead: resolvedGitHead,
    cargoLockSha256: sources.cargoLockSha256,
    brokerSourcesSha256: sources.brokerSourcesSha256,
    brokerBinarySha256,
    rustcVersion: stamp?.rustcVersion ?? resolvedRustcVersion,
    staleReasons,
  };
}

/**
 * Stages native-bin/ (broker binary when present + provenance manifest.json) into `stageDir`.
 * When `requireBroker` is true, fails closed on missing, wrong-platform, or stale/unverified broker binaries.
 * In non-strict local dev mode (`requireBroker: false`), preserves fallback behaviour while recording full provenance.
 */
export function stageNativeBroker({
  root,
  stageDir,
  requireBroker = false,
  brokerCandidates,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  gitHead,
  rustcVersion,
} = {}) {
  const provenance = evaluateNativeBrokerProvenance({
    root,
    brokerCandidates,
    platform,
    arch,
    env,
    gitHead,
    rustcVersion,
  });

  if (requireBroker && (!provenance.brokerPresent || !provenance.platformMatch || !provenance.brokerFresh)) {
    const details = provenance.staleReasons.length ? provenance.staleReasons.join('; ') : 'broker provenance check failed';
    throw new Error(`Strict native broker packaging refused (--require-broker): ${details}`);
  }

  const nativeBinStage = path.join(stageDir, 'native-bin');
  fs.mkdirSync(nativeBinStage, { recursive: true });
  const brokerDest = path.join(nativeBinStage, provenance.binary);
  if (provenance.brokerPresent && provenance.brokerSource) {
    fs.copyFileSync(provenance.brokerSource, brokerDest);
    if (sha256Hex(fs.readFileSync(brokerDest)) !== provenance.brokerBinarySha256) {
      throw new Error('Staged broker differs from the validated binary. Rebuild before packaging.');
    }
  } else {
    fs.rmSync(brokerDest, { force: true });
  }

  const manifest = {
    manifestVersion: provenance.manifestVersion,
    brokerPresent: provenance.brokerPresent,
    brokerFresh: provenance.brokerFresh,
    provenanceVerified: provenance.provenanceVerified,
    strictMode: !!requireBroker,
    binary: provenance.binary,
    platform: provenance.platform,
    arch: provenance.arch,
    gitHead: provenance.gitHead,
    cargoLockSha256: provenance.cargoLockSha256,
    brokerSourcesSha256: provenance.brokerSourcesSha256,
    brokerBinarySha256: provenance.brokerBinarySha256,
    rustcVersion: provenance.rustcVersion,
    staleReasons: provenance.staleReasons,
  };
  const manifestPath = path.join(nativeBinStage, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return { nativeBinDir: nativeBinStage, manifestPath, brokerDest: provenance.brokerPresent ? brokerDest : null, manifest };
}

// A staged shell has no Git directory. Never accept a revision string alone, or override an actual checkout.
export async function packagingRevision(root, env = process.env) {
  const direct = detectGitHead(root);
  if (direct || !env.AOS_FROZEN_SOURCE_REPO) return direct;
  const repo = env.AOS_FROZEN_SOURCE_REPO;
  const head = env.AOS_FROZEN_SOURCE_HEAD;
  const expected = env.AOS_FROZEN_SOURCE_HASH;
  if (!path.isAbsolute(repo) || !head || !expected || detectGitHead(repo) !== head) {
    throw new Error('Strict native broker packaging refused: missing or mismatched source revision.');
  }
  const { sourceFingerprint } = await import('../scripts/build-identity.mjs');
  const source = sourceFingerprint(repo);
  if (source.commit !== head || source.fingerprint !== expected || sourceFingerprint(root).fingerprint !== expected) {
    throw new Error('Strict native broker packaging refused: frozen source differs from the recorded checkout.');
  }
  return head;
}

export function desktopPackageManifest(source, channel, productName) {
  return {
    name: channel === 'v2' ? 'lattice-aspect-desktop' : 'agentic-os-desktop',
    productName,
    version: source.version,
    description: 'Lattice Aspect',
    ...(source.author ? { author: source.author } : {}),
    private: true,
    type: 'module',
    main: 'app-dist/desktop/main.js',
  };
}

async function main() {
  // Stage only the shell, not this repo's operational data, client/server build, dependencies or session records.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const argv = process.argv.slice(2);
  const rawChannelIndex = argv.indexOf('--channel');
  const rawChannelArg = rawChannelIndex >= 0 ? argv[rawChannelIndex + 1] : argv.find((a) => a.startsWith('--channel='))?.slice('--channel='.length);
  if (rawChannelArg !== undefined && !normalizeInstallChannel(rawChannelArg)) {
    process.stderr.write(`Refused: unknown --channel "${rawChannelArg}" (expected v1 or v2).\n`);
    process.exit(2);
  }
  const standalone = argv.includes('--standalone');
  if (standalone && (rawChannelArg !== 'v2' || process.env.AOS_V2_DEFAULT_REPO?.trim() || !/^[0-9a-f]{64}$/.test(process.env.AOS_BUILD_STAMP ?? ''))) {
    throw new Error('The standalone installer needs a frozen v2 build without a default repository.');
  }
  const requireBroker = standalone || argv.includes('--require-broker') || process.env.AOS_REQUIRE_BROKER === '1';
  const channel = resolveInstallChannel({ argv, env: process.env });
  const profile = channelProfile(channel);
  const stage = path.join(root, profile.stageDir);
  fs.mkdirSync(stage, { recursive: true });
  fs.cpSync(path.join(root, 'app-dist'), path.join(stage, 'app-dist'), { recursive: true });
  fs.cpSync(path.join(root, 'desktop/assets'), path.join(stage, 'desktop/assets'), { recursive: true });
  // Stage the standalone native Win32 custody broker outside app.asar (resources/native-bin) with provenance metadata.
  try {
    const gitHead = requireBroker ? await packagingRevision(root) : undefined;
    stageNativeBroker({ root, stageDir: stage, requireBroker, env: process.env, gitHead });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
  // Write the channel marker for v2 shells (and ensure v1 staging never inherits a stale v2 marker).
  const channelFile = path.join(stage, 'app-dist', CHANNEL_MANIFEST_FILE);
  if (channel === 'v2') {
    const explicitDefaultRepo = process.env.AOS_V2_DEFAULT_REPO?.trim();
    const rootInfo = detectCheckoutInfo(root);
    let defaultRepo;
    if (explicitDefaultRepo) {
      if (!path.isAbsolute(explicitDefaultRepo)) {
        process.stderr.write(`Refused: AOS_V2_DEFAULT_REPO (${explicitDefaultRepo}) must be an absolute path.\n`);
        process.exit(2);
      }
      const resolved = path.resolve(explicitDefaultRepo);
      const info = detectCheckoutInfo(resolved);
      if (info.isGit && !info.isWorktree) {
        process.stderr.write(`Refused: AOS_V2_DEFAULT_REPO (${resolved}) is a primary git checkout; v2 must target a linked worktree or isolated copy.\n`);
        process.exit(2);
      }
      if (rootInfo.isGit && samePath(resolved, rootInfo.mainCheckout)) {
        process.stderr.write(`Refused: AOS_V2_DEFAULT_REPO (${resolved}) points to v1's primary checkout (${rootInfo.mainCheckout}).\n`);
        process.exit(2);
      }
      try {
        assertV2IsolatedPath('AOS_V2_DEFAULT_REPO', resolved);
      } catch (err) {
        process.stderr.write(`Refused: ${err.message}\n`);
        process.exit(2);
      }
      defaultRepo = resolved;
    } else if (!standalone && rootInfo.isGit && rootInfo.isWorktree) {
      try {
        assertV2IsolatedPath('defaultRepo', root);
        defaultRepo = root;
      } catch {
        defaultRepo = undefined;
      }
    }
    fs.writeFileSync(channelFile, JSON.stringify({ version: 1, channel: 'v2', ...(standalone ? { runtime: 'installed' } : {}), ...(defaultRepo ? { defaultRepo } : {}) }, null, 2) + '\n');
  } else {
    fs.rmSync(channelFile, { force: true });
  }
  // The shell's build stamp (Issues and Releases A2, shared/build-identity.ts): release.mjs fixes it before compiling and
  // hands it in as AOS_BUILD_STAMP; the shell reads app-dist/build-stamp.json and tells its page. A build without one
  // (by hand) carries none, and no stamp from an earlier staging is left behind.
  const stampFile = path.join(stage, 'app-dist', 'build-stamp.json'), stamp = process.env.AOS_BUILD_STAMP ?? '';
  if (/^[0-9a-f]{64}$/.test(stamp)) fs.writeFileSync(stampFile, JSON.stringify({ stamp, builtAt: process.env.AOS_BUILD_TIME ?? null }) + '\n');
  else fs.rmSync(stampFile, { force: true });
  const source = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(desktopPackageManifest(source, channel, profile.productName), null, 2) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
