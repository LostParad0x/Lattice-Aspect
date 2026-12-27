// Builds the standalone plain-Node `lattice-host` executable bundle (WP-6 Stage 8 prep)
// with zero direct or transitive Electron imports.
//
//   node scripts/build-headless-host.mjs --out-dir <dir>
//
// (No #! line: tests import this file, and Vitest does not strip a #! line that ends in CRLF.)
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { extractModuleSpecifiers, isForbiddenElectronSpecifier } from './check-host-imports.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_ENTRY = path.join(REPO_ROOT, 'server', 'headless-host', 'cli.ts');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'dist', 'headless-host');
const BUILTIN_SPECIFIERS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
]);
const RAW_ELECTRON_IMPORT_RE = /\b(?:from\s+['"](?:node:)?electron(?:-updater)?(?:\/[^'"]*)?['"]|require\(\s*['"](?:node:)?electron(?:-updater)?(?:\/[^'"]*)?['"]\s*\)|import\(\s*['"](?:node:)?electron(?:-updater)?(?:\/[^'"]*)?['"]\s*\))/i;

/**
 * esbuild plugin that fails the build immediately if ANY direct or transitive import
 * resolves to `electron`, `electron-updater`, `node:electron`, or any file under `desktop/`.
 */
function createNoElectronPlugin() {
  return {
    name: 'lattice-no-electron-boundary',
    setup(build) {
      build.onResolve({ filter: /^(?:node:)?electron(?:-updater)?(?:\/|$)/i }, (args) => ({
        errors: [
          {
            text: `Forbidden Electron import "${args.path}" reached from "${args.importer || '<entry>'}" in standalone lattice-host build.`,
          },
        ],
      }));
      build.onLoad({ filter: /[\\/]desktop[\\/]/i }, (args) => ({
        errors: [
          {
            text: `Forbidden desktop/ Electron shell source "${args.path}" reached in standalone lattice-host build.`,
          },
        ],
      }));
    },
  };
}

function isNodeBuiltinSpecifier(specifier) {
  const s = specifier.trim();
  return BUILTIN_SPECIFIERS.has(s);
}

/**
 * Bundles `server/headless-host/cli.ts` into a self-contained Node >= 22 ESM file (`lattice-host.mjs`)
 * and emits `build-manifest.json` with SHA-256 integrity metadata and zero-Electron / zero-external-dep proof.
 * Fails closed if any direct or transitive `electron` import, `desktop/` input, or non-builtin external import
 * is detected during or after bundling.
 */
export async function buildHeadlessHost(options = {}) {
  const outDir = path.resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const entryPoint = path.resolve(options.entryPoint ?? DEFAULT_ENTRY);
  fs.mkdirSync(outDir, { recursive: true });

  const bundlePath = path.join(outDir, 'lattice-host.mjs');
  const manifestPath = path.join(outDir, 'build-manifest.json');

  const buildResult = await esbuild.build({
    entryPoints: [entryPoint],
    outfile: bundlePath,
    bundle: true,
    metafile: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    minify: false,
    logLevel: 'silent',
    banner: {
      js: '#!/usr/bin/env node\n',
    },
    plugins: [createNoElectronPlugin()],
  });

  const inputKeys = Object.keys(buildResult.metafile?.inputs ?? {});
  const forbiddenInputs = inputKeys.filter((k) => {
    const norm = k.replace(/\\/g, '/').toLowerCase();
    return norm.startsWith('desktop/')
      || norm.includes('/desktop/')
      || norm.includes('node_modules/electron/')
      || norm.includes('node_modules/electron-updater/');
  });
  if (forbiddenInputs.length > 0) {
    fs.rmSync(bundlePath, { force: true });
    throw new Error(`Standalone lattice-host build included forbidden Electron/desktop inputs: ${forbiddenInputs.join(', ')}`);
  }

  const bundleBytes = fs.readFileSync(bundlePath);
  const bundleSource = bundleBytes.toString('utf8');

  // Post-build AST specifier verification on the emitted bundle (strip shebang before TS parse).
  const parseText = bundleSource.startsWith('#!') ? bundleSource.slice(bundleSource.indexOf('\n') + 1) : bundleSource;
  const specifiers = extractModuleSpecifiers(bundlePath, parseText);
  const forbidden = specifiers.filter((spec) => isForbiddenElectronSpecifier(spec) || /^node:electron(?:-updater)?(?:\/|$)/i.test(spec.trim()));
  if (forbidden.length > 0 || RAW_ELECTRON_IMPORT_RE.test(parseText)) {
    fs.rmSync(bundlePath, { force: true });
    throw new Error(`Standalone lattice-host bundle contained forbidden Electron specifiers: ${forbidden.join(', ') || 'raw electron import/require'}`);
  }

  const externalImports = specifiers.filter((spec) => !isNodeBuiltinSpecifier(spec)).sort();
  if (externalImports.length > 0) {
    fs.rmSync(bundlePath, { force: true });
    throw new Error(`Standalone lattice-host bundle must have zero non-builtin external runtime imports; found: ${externalImports.join(', ')}`);
  }
  const nodeBuiltins = specifiers.filter((spec) => isNodeBuiltinSpecifier(spec)).sort();

  const sha256 = crypto.createHash('sha256').update(bundleBytes).digest('hex');
  const manifest = {
    name: 'lattice-host',
    protocolVersion: 1,
    nodeMinMajor: 22,
    entry: 'lattice-host.mjs',
    sha256,
    sizeBytes: bundleBytes.byteLength,
    electronImports: 0,
    externalImports,
    nodeBuiltins,
    bundledInputCount: inputKeys.length,
    standaloneZeroDeps: true,
    builtAt: new Date().toISOString(),
  };

  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { outDir, bundlePath, manifestPath, manifest };
}

/**
 * Verifies a built `lattice-host.mjs` bundle executes cleanly under plain Node (`--capabilities`)
 * with zero Electron runtime and zero `'cursor'` provider entries.
 */
export async function verifyBuiltHeadlessHost(bundlePath, options = {}) {
  const cwd = options.cwd ?? path.dirname(bundlePath);
  const args = [bundlePath, '--capabilities'];
  for (const root of options.allowedRoots ?? []) {
    args.push('--allowed-root', root);
  }
  const stdout = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
      },
    });
    let out = '';
    let err = '';
    const timer = globalThis.setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
      reject(new Error(`Timed out verifying standalone bundle: ${bundlePath}`));
    }, options.timeoutMs ?? 15_000);
    child.stdout?.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr?.on('data', (c) => { err += c.toString('utf8'); });
    child.once('error', (e) => { globalThis.clearTimeout(timer); reject(e); });
    child.once('exit', (code) => {
      globalThis.clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`Standalone bundle --capabilities exited with code ${String(code)}: ${err}`));
    });
  });

  const caps = JSON.parse(stdout);
  if (caps.protocolVersion !== 1 || !Array.isArray(caps.providers) || caps.providers.includes('cursor')) {
    throw new Error(`Standalone bundle returned invalid capabilities JSON: ${stdout}`);
  }
  return caps;
}

function parseCliArgs(argv) {
  let outDir = DEFAULT_OUT_DIR;
  let verify = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) throw new Error('Missing directory path after --out-dir.');
      outDir = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--out-dir=')) {
      const val = arg.slice('--out-dir='.length).trim();
      if (!val) throw new Error('Missing directory path after --out-dir=.');
      outDir = val;
      continue;
    }
    if (arg === '--verify') {
      verify = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/build-headless-host.mjs [--out-dir <dir>] [--verify]');
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return { outDir, verify };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  try {
    const { outDir, verify } = parseCliArgs(process.argv.slice(2));
    const result = await buildHeadlessHost({ outDir });
    if (verify) {
      await verifyBuiltHeadlessHost(result.bundlePath);
    }
    console.log(
      `Built standalone lattice-host (${result.manifest.sizeBytes} bytes, sha256=${result.manifest.sha256.slice(0, 12)}..., electronImports=0, externalImports=0) -> ${result.bundlePath}`,
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
