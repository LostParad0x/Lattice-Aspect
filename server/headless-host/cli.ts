import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAllowedRoots, type AllowedRootsOptions } from './allowlist.js';
import {
  HeadlessHostLoopbackServer,
  type HeadlessHostDetailedCapabilities,
} from './host-server.js';
import { assertLoopbackBindHost } from './transport.js';

export const MIN_HEADLESS_HOST_NODE_MAJOR = 22 as const;

export interface ParsedHeadlessHostCliArgs {
  readonly mode: 'capabilities' | 'serve' | 'help';
  readonly allowedRoots: readonly string[];
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly pairingKey?: string;
  readonly pairingKeyEnv?: string;
  readonly pairingKeyFile?: string;
  readonly stateDir?: string;
  readonly maxConcurrentOperations?: number;
  readonly maxOperationsPerMinute?: number;
  readonly maxTotalOperationsPerSession?: number;
  readonly vaultPaths: readonly string[];
}

export interface HeadlessHostCliIo {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly nodeVersion?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowlistOptions?: AllowedRootsOptions;
}

const USAGE_TEXT = [
  'Lattice Aspect Headless Execution Host CLI (local/loopback foundation)',
  '',
  'Usage:',
  '  lattice-host serve --allowed-root <abs-path> [--port <0|1..65535>] [--host 127.0.0.1] [--pairing-key-file <path> | --pairing-key-env <ENV>] [--state-dir <path>]',
  '  lattice-host --capabilities [--allowed-root <abs-path>]',
  '  lattice-host --help',
  '',
  'Commands & Flags:',
  '  serve                       Start the loopback-only (127.0.0.1) execution host server.',
  '  --capabilities              Print sanitized HeadlessHostCapabilities JSON (zero secrets).',
  '  --allowed-root <path>       Declare an explicit absolute root directory (repeatable; required for serve).',
  '  --host <127.0.0.1>          Loopback bind address (only 127.0.0.1 is permitted).',
  '  --port <port>               Loopback TCP port (0 for ephemeral OS-picked port; default 0).',
  '  --pairing-key-file <path>   Owner-only (0600) one-time pairing key file (reads if non-empty, or generates & writes atomically).',
  '  --pairing-key-env <VAR>     Read one-time pairing key from environment variable VAR.',
  '  --pairing-key <key>         One-time pairing key (discouraged: prefer --pairing-key-file or --pairing-key-env).',
  '  --state-dir <path>          Optional directory for atomic durable host receipt ledger.',
  '  --max-concurrent-ops <n>    Max concurrent pending+running operations (default 8).',
  '  --max-ops-per-minute <n>    Max accepted operations per 60-second window (default 30).',
  '  --max-session-ops <n>       Max total operations per paired session (default 1000).',
  '  --vault-path <path>         Explicit Obsidian Vault path to deny (repeatable).',
  '  -h, --help                  Show this usage summary.',
].join('\n');

function parseNodeMajor(versionString: string): number {
  const match = /^v?(\d+)/.exec(versionString.trim());
  return match ? Number(match[1]) : 0;
}

function parsePortValue(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid port value: ${raw}`);
  }
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`Port must be an integer between 0 and 65535: ${raw}`);
  }
  return n;
}

function parsePositiveIntFlag(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid integer value for ${flagName}: ${raw}`);
  }
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flagName} must be a positive integer: ${raw}`);
  }
  return n;
}

export function buildCliCapabilities(
  allowedRoots: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
  allowlistOptions?: AllowedRootsOptions,
): HeadlessHostDetailedCapabilities {
  const normalizedRoots = allowedRoots.length > 0
    ? validateAllowedRoots(allowedRoots, allowlistOptions)
    : [];
  const normalizedPlatform: 'win32' | 'darwin' | 'linux' = platform === 'win32'
    ? 'win32'
    : platform === 'darwin'
      ? 'darwin'
      : 'linux';
  return {
    protocolVersion: 1,
    platform: normalizedPlatform,
    // Truthful: standalone lattice-host executes scoped stand-in tasks only, NOT real provider CLIs.
    providers: [],
    executionModes: ['standin-artifact', 'standin-sleep'],
    supportsRealProviderExecution: false,
    supportsScopedStandInExecution: true,
    supportsWorktrees: true,
    supportsJobCustody: true,
    allowedRoots: normalizedRoots,
  };
}

/**
 * Reads an existing owner-only (`0600`) pairing key file, or atomically generates and writes
 * a fresh one-time pairing key with owner-only (`0600`) permissions when the file does not exist
 * or is empty. Refuses symlinks, traversal segments, and overly permissive POSIX file modes.
 */
export function resolveOrWritePairingKeyFile(
  rawFilePath: string,
  platform: NodeJS.Platform = process.platform,
): { readonly pairingKey: string; readonly resolvedPath: string; readonly generatedByHost: boolean } {
  const trimmed = typeof rawFilePath === 'string' ? rawFilePath.trim() : '';
  if (!trimmed || trimmed.includes('\0') || trimmed.split(/[\\/]+/).includes('..')) {
    throw new Error('Invalid --pairing-key-file path (must be non-empty without traversal or NUL bytes).');
  }
  const resolvedPath = path.resolve(trimmed);

  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(resolvedPath, { throwIfNoEntry: false });
  } catch (err) {
    throw new Error(`Cannot inspect pairing key file: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (stat) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Refusing symlinked or non-regular --pairing-key-file.');
    }
    if (platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new Error('Refusing --pairing-key-file with group/other permissions; run chmod 600 first.');
    }
    const existing = fs.readFileSync(resolvedPath, 'utf8').trim();
    if (existing) {
      if (existing.length < 16 || /[\r\n\0]/.test(existing)) {
        throw new Error('Pairing key file must contain a single-line key of at least 16 characters.');
      }
      return { pairingKey: existing, resolvedPath, generatedByHost: false };
    }
  }

  const generated = `lhp_${crypto.randomBytes(24).toString('hex')}`;
  const parentDir = path.dirname(resolvedPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${resolvedPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmpPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  if (platform !== 'win32') {
    fs.chmodSync(tmpPath, 0o600);
  }
  fs.renameSync(tmpPath, resolvedPath);
  if (platform !== 'win32') {
    fs.chmodSync(resolvedPath, 0o600);
  }
  return { pairingKey: generated, resolvedPath, generatedByHost: true };
}

export function parseHeadlessHostCliArgs(argv: readonly string[]): ParsedHeadlessHostCliArgs {
  let mode: 'capabilities' | 'serve' | 'help' | undefined;
  const allowedRoots: string[] = [];
  const vaultPaths: string[] = [];
  let host = assertLoopbackBindHost('127.0.0.1');
  let port = 0;
  let pairingKey: string | undefined;
  let pairingKeyEnv: string | undefined;
  let pairingKeyFile: string | undefined;
  let stateDir: string | undefined;
  let maxConcurrentOperations: number | undefined;
  let maxOperationsPerMinute: number | undefined;
  let maxTotalOperationsPerSession: number | undefined;

  const takeValue = (flag: string, i: number): [string, number] => {
    const next = argv[i + 1];
    if (!next || next.startsWith('-')) {
      throw new Error(`Missing argument after ${flag}.`);
    }
    return [next, i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === 'serve' || arg === '--serve') {
      mode = 'serve';
      continue;
    }
    if (arg === '--capabilities') {
      mode = 'capabilities';
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      mode = 'help';
      continue;
    }
    if (arg === '--allowed-root') {
      const [val, nextIdx] = takeValue('--allowed-root', i);
      allowedRoots.push(val);
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--allowed-root=')) {
      const value = arg.slice('--allowed-root='.length);
      if (!value.trim()) throw new Error('Missing absolute path argument after --allowed-root=.');
      allowedRoots.push(value);
      continue;
    }
    if (arg === '--host') {
      const [val, nextIdx] = takeValue('--host', i);
      host = assertLoopbackBindHost(val);
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--host=')) {
      host = assertLoopbackBindHost(arg.slice('--host='.length));
      continue;
    }
    if (arg === '--port') {
      const [val, nextIdx] = takeValue('--port', i);
      port = parsePortValue(val);
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--port=')) {
      port = parsePortValue(arg.slice('--port='.length));
      continue;
    }
    if (arg === '--pairing-key') {
      const [val, nextIdx] = takeValue('--pairing-key', i);
      pairingKey = val;
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--pairing-key=')) {
      const val = arg.slice('--pairing-key='.length).trim();
      if (!val) throw new Error('Missing value after --pairing-key=.');
      pairingKey = val;
      continue;
    }
    if (arg === '--pairing-key-env') {
      const [val, nextIdx] = takeValue('--pairing-key-env', i);
      pairingKeyEnv = val;
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--pairing-key-env=')) {
      const val = arg.slice('--pairing-key-env='.length).trim();
      if (!val) throw new Error('Missing variable name after --pairing-key-env=.');
      pairingKeyEnv = val;
      continue;
    }
    if (arg === '--pairing-key-file') {
      const [val, nextIdx] = takeValue('--pairing-key-file', i);
      pairingKeyFile = val;
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--pairing-key-file=')) {
      const val = arg.slice('--pairing-key-file='.length).trim();
      if (!val) throw new Error('Missing file path after --pairing-key-file=.');
      pairingKeyFile = val;
      continue;
    }
    if (arg === '--state-dir') {
      const [val, nextIdx] = takeValue('--state-dir', i);
      stateDir = val;
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--state-dir=')) {
      const val = arg.slice('--state-dir='.length).trim();
      if (!val) throw new Error('Missing directory path after --state-dir=.');
      stateDir = val;
      continue;
    }
    if (arg === '--max-concurrent-ops') {
      const [val, nextIdx] = takeValue('--max-concurrent-ops', i);
      maxConcurrentOperations = parsePositiveIntFlag(val, '--max-concurrent-ops');
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--max-concurrent-ops=')) {
      maxConcurrentOperations = parsePositiveIntFlag(arg.slice('--max-concurrent-ops='.length), '--max-concurrent-ops');
      continue;
    }
    if (arg === '--max-ops-per-minute') {
      const [val, nextIdx] = takeValue('--max-ops-per-minute', i);
      maxOperationsPerMinute = parsePositiveIntFlag(val, '--max-ops-per-minute');
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--max-ops-per-minute=')) {
      maxOperationsPerMinute = parsePositiveIntFlag(arg.slice('--max-ops-per-minute='.length), '--max-ops-per-minute');
      continue;
    }
    if (arg === '--max-session-ops') {
      const [val, nextIdx] = takeValue('--max-session-ops', i);
      maxTotalOperationsPerSession = parsePositiveIntFlag(val, '--max-session-ops');
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--max-session-ops=')) {
      maxTotalOperationsPerSession = parsePositiveIntFlag(arg.slice('--max-session-ops='.length), '--max-session-ops');
      continue;
    }
    if (arg === '--vault-path') {
      const [val, nextIdx] = takeValue('--vault-path', i);
      vaultPaths.push(val);
      i = nextIdx;
      continue;
    }
    if (arg.startsWith('--vault-path=')) {
      const val = arg.slice('--vault-path='.length).trim();
      if (!val) throw new Error('Missing path after --vault-path=.');
      vaultPaths.push(val);
      continue;
    }
    throw new Error(`Unknown flag or argument: ${arg}`);
  }

  if (!mode) {
    throw new Error('No command specified. Pass serve, --capabilities, or --help.');
  }

  return {
    mode,
    allowedRoots,
    host,
    port,
    ...(pairingKey !== undefined ? { pairingKey } : {}),
    ...(pairingKeyEnv !== undefined ? { pairingKeyEnv } : {}),
    ...(pairingKeyFile !== undefined ? { pairingKeyFile } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(maxConcurrentOperations !== undefined ? { maxConcurrentOperations } : {}),
    ...(maxOperationsPerMinute !== undefined ? { maxOperationsPerMinute } : {}),
    ...(maxTotalOperationsPerSession !== undefined ? { maxTotalOperationsPerSession } : {}),
    vaultPaths,
  };
}

/**
 * Executes the plain-Node Lattice Aspect headless host CLI for synchronous subcommands (`--capabilities`, `--help`).
 * Returns a standard POSIX exit code (`0` on success, `2` on invalid flags/usage, `1` on runtime/version error).
 */
export function runHeadlessHostCli(argv: readonly string[] = process.argv.slice(2), io: HeadlessHostCliIo = {}): number {
  const stdout = io.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const stderr = io.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  const nodeVersion = io.nodeVersion ?? process.versions.node;

  const major = parseNodeMajor(nodeVersion);
  if (major < MIN_HEADLESS_HOST_NODE_MAJOR) {
    stderr(`Lattice Aspect headless host requires Node.js >= ${MIN_HEADLESS_HOST_NODE_MAJOR} (found ${nodeVersion}).\n`);
    return 1;
  }

  let parsed: ParsedHeadlessHostCliArgs;
  try {
    parsed = parseHeadlessHostCliArgs(argv);
  } catch (err) {
    stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.mode === 'help') {
    stdout(`${USAGE_TEXT}\n`);
    return 0;
  }

  if (parsed.mode === 'serve') {
    stderr('Use runHeadlessHostCliAsync() or invoke lattice-host directly for serve mode.\n');
    return 2;
  }

  try {
    const allowlistOptions: AllowedRootsOptions | undefined = parsed.vaultPaths.length > 0
      ? {
          ...io.allowlistOptions,
          vaultPaths: [...(io.allowlistOptions?.vaultPaths ?? []), ...parsed.vaultPaths],
        }
      : io.allowlistOptions;
    const capabilities = buildCliCapabilities(parsed.allowedRoots, io.platform, allowlistOptions);
    stdout(`${JSON.stringify(capabilities, null, 2)}\n`);
    return 0;
  } catch (err) {
    stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
}

/**
 * Asynchronous CLI entrypoint supporting `serve` (strictly `127.0.0.1` loopback), `--capabilities`, and `--help`.
 */
export async function runHeadlessHostCliAsync(
  argv: readonly string[] = process.argv.slice(2),
  io: HeadlessHostCliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const stderr = io.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  const nodeVersion = io.nodeVersion ?? process.versions.node;

  const major = parseNodeMajor(nodeVersion);
  if (major < MIN_HEADLESS_HOST_NODE_MAJOR) {
    stderr(`Lattice Aspect headless host requires Node.js >= ${MIN_HEADLESS_HOST_NODE_MAJOR} (found ${nodeVersion}).\n`);
    return 1;
  }

  let parsed: ParsedHeadlessHostCliArgs;
  try {
    parsed = parseHeadlessHostCliArgs(argv);
  } catch (err) {
    stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.mode !== 'serve') {
    return runHeadlessHostCli(argv, io);
  }

  const env = io.env ?? process.env;
  let pairingKey = parsed.pairingKey;
  let cleanupGeneratedKeyFile: (() => void) | undefined;

  if (!pairingKey && parsed.pairingKeyFile) {
    try {
      const resolved = resolveOrWritePairingKeyFile(parsed.pairingKeyFile, io.platform);
      pairingKey = resolved.pairingKey;
      if (resolved.generatedByHost) {
        cleanupGeneratedKeyFile = () => {
          try { fs.rmSync(resolved.resolvedPath, { force: true }); } catch { /* ignore */ }
        };
      }
    } catch (err) {
      stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
  } else if (!pairingKey && parsed.pairingKeyEnv) {
    const fromEnv = env[parsed.pairingKeyEnv]?.trim();
    if (!fromEnv) {
      stderr(`Environment variable ${parsed.pairingKeyEnv} is empty or unset.\n`);
      return 2;
    }
    pairingKey = fromEnv;
  }

  const allowlistOptions: AllowedRootsOptions | undefined = parsed.vaultPaths.length > 0
    ? {
        ...io.allowlistOptions,
        vaultPaths: [...(io.allowlistOptions?.vaultPaths ?? []), ...parsed.vaultPaths],
      }
    : io.allowlistOptions;

  let server: HeadlessHostLoopbackServer;
  try {
    server = new HeadlessHostLoopbackServer({
      host: parsed.host,
      port: parsed.port,
      allowedRoots: parsed.allowedRoots,
      pairingKey,
      ...(parsed.stateDir ? { stateDir: parsed.stateDir } : {}),
      ...(parsed.maxConcurrentOperations !== undefined ? { maxConcurrentOperations: parsed.maxConcurrentOperations } : {}),
      ...(parsed.maxOperationsPerMinute !== undefined ? { maxOperationsPerMinute: parsed.maxOperationsPerMinute } : {}),
      ...(parsed.maxTotalOperationsPerSession !== undefined ? { maxTotalOperationsPerSession: parsed.maxTotalOperationsPerSession } : {}),
      ...(cleanupGeneratedKeyFile ? { onPairingKeyBurned: cleanupGeneratedKeyFile } : {}),
      allowlistOptions,
    });
  } catch (err) {
    cleanupGeneratedKeyFile?.();
    stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  try {
    const ready = await server.start();
    // Emit one sanitized JSON ready line (NEVER includes pairingKey, session tokens, recovery tokens, or private keys)
    stdout(`${JSON.stringify(ready)}\n`);
  } catch (err) {
    stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    await server.close().catch(() => undefined);
    cleanupGeneratedKeyFile?.();
    return 1;
  }

  await new Promise<void>((resolve) => {
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      void server.close().finally(resolve);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

  return 0;
}

/**
 * Clean main-module guard so importing `cli.ts` in tests or services never auto-starts CLI execution.
 */
export function isHeadlessHostMain(
  argv1: string | undefined = process.argv[1],
  metaUrl: string = import.meta.url,
): boolean {
  if (!argv1) return false;
  try {
    return path.resolve(argv1) === path.resolve(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isHeadlessHostMain()) {
  void runHeadlessHostCliAsync(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
