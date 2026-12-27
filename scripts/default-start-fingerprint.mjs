#!/usr/bin/env node
/**
 * Deterministic default-start fingerprint tool for Lattice Aspect (Activation 1 trial tooling).
 *
 * Boots the real service in a fresh temporary stand-in data/vault root with zero switch overrides
 * (true v1 or v2 channel defaults), records normalized:
 *   1. filesWritten     (relative paths under the temp dataDir; page.key contents are never exported)
 *   2. processesStarted (child processes spawned during default start)
 *   3. routes           (sorted HTTP METHOD + path entries registered on the Hono app)
 *   4. status           (normalized GET /api/native-hosts/status snapshot)
 *
 * Usage:
 *   node scripts/default-start-fingerprint.mjs [--channel v1|v2] [--repo <dir>] [--out <file>]
 *   node scripts/default-start-fingerprint.mjs --compare <base.json> <candidate.json>
 */

import childProcess from 'node:child_process';
import fs from 'node:fs';
import module from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.resolve(HERE, '..');

function parseArgs(argv) {
  const opts = {
    channel: 'v2',
    repo: DEFAULT_REPO,
    out: undefined,
    compare: undefined,
    worker: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--channel' && argv[i + 1]) {
      opts.channel = argv[++i];
    } else if (arg === '--repo' && argv[i + 1]) {
      opts.repo = path.resolve(argv[++i]);
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (arg === '--compare' && argv[i + 1] && argv[i + 2]) {
      opts.compare = [path.resolve(argv[++i]), path.resolve(argv[++i])];
    } else if (arg === '--worker') {
      opts.worker = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (opts.channel !== 'v1' && opts.channel !== 'v2') {
    throw new Error(`Invalid --channel '${opts.channel}' (expected 'v1' or 'v2').`);
  }
  return opts;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeText(value, ctx) {
  if (typeof value !== 'string') return value;
  let out = value;
  for (const [raw, token] of ctx.pathTokens) {
    if (!raw) continue;
    out = out.replace(new RegExp(escapeRegExp(raw), 'gi'), token);
    const fwd = raw.replace(/\\/g, '/');
    if (fwd !== raw) out = out.replace(new RegExp(escapeRegExp(fwd), 'gi'), token);
  }
  out = out
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '<iso>')
    .replace(/\b[0-9a-f]{64}\b/gi, '<sha256>')
    .replace(/\b[0-9a-f]{32}\b/gi, '<hex32>')
    .replace(/\b[0-9a-f]{16}\b/gi, '<hex16>')
    .replace(/\\\\\.\\pipe\\[A-Za-z0-9._-]+/gi, '\\\\.\\pipe\\<pipe>')
    .replace(/\b\d+\s*ms\b/g, '<ms>')
    .replace(new RegExp(`\\b${ctx.port}\\b`, 'g'), '<port>')
    .replace(new RegExp(`\\b${ctx.clientDevPort}\\b`, 'g'), '<clientPort>')
    .replace(new RegExp(`\\b${process.pid}\\b`, 'g'), '<pid>');
  return out;
}

function normalizeValue(val, ctx, keyName = '') {
  if (val === null || val === undefined) return val;
  if (typeof val === 'number') {
    if (
      keyName === 'pid'
      || keyName === 'brokerPid'
      || keyName === 'hostPid'
      || keyName === 'port'
      || keyName.endsWith('Pid')
    ) {
      return '<pid>';
    }
    if (keyName === 'ageMs' || keyName.endsWith('AgeMs') || keyName === 'uptimeMs' || keyName === 'durationMs') {
      return '<ms>';
    }
    return val;
  }
  if (typeof val === 'string') {
    if (keyName === 'bootId' || keyName === 'instanceId' || keyName === 'sessionId' || keyName === 'generation') {
      return '<id>';
    }
    if (keyName === 'buildId' || keyName === 'stamp' || keyName === 'commit' || keyName === 'fingerprint') {
      return '<build>';
    }
    return normalizeText(val, ctx);
  }
  if (Array.isArray(val)) {
    return val.map((item) => normalizeValue(item, ctx));
  }
  if (typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      out[k] = normalizeValue(val[k], ctx, k);
    }
    return out;
  }
  return val;
}

function normalizeArgShape(args, ctx) {
  const list = Array.isArray(args) ? args : [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const tok = String(list[i]);
    if (tok === '--owner-pid' && list[i + 1] !== undefined) {
      out.push('--owner-pid', '<pid>');
      i += 1;
      continue;
    }
    if (tok === '--port' && list[i + 1] !== undefined) {
      out.push('--port', '<port>');
      i += 1;
      continue;
    }
    if (/^\d+$/.test(tok) && tok.length >= 2) {
      out.push('<num>');
      continue;
    }
    out.push(normalizeText(tok, ctx));
  }
  return out;
}

function listFilesRecursive(rootDir, baseDir = rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, baseDir));
    } else if (entry.isFile()) {
      let rel = path.relative(baseDir, full).replace(/\\/g, '/');
      // Normalize transient SQLite WAL/SHM sidecars and timestamped backup/lock names.
      if (rel.endsWith('-wal') || rel.endsWith('-shm') || rel.endsWith('.tmp')) continue;
      rel = rel
        .replace(/\d{8}-\d{6}/g, '<stamp>')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>');
      out.push(rel);
    }
  }
  return [...new Set(out)].sort();
}

function allocateFreePort(avoid) {
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const srv = net.createServer();
      srv.unref();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => {
          if ([4870, 4890, 4920].some(start => port >= start && port <= start + 5)) { tryOnce(); return; }
          if (avoid.has(port)) { tryOnce(); return; }
          resolve(port);
        });
      });
    };
    tryOnce();
  });
}

function stripSwitchOverrides(env) {
  const clean = { ...env };
  for (const k of Object.keys(clean)) {
    if (
      k.startsWith('LATTICE_NATIVE_')
      || k.startsWith('AOS_NATIVE_')
      || k === 'LATTICE_ROOMS_BACKEND'
      || k === 'LATTICE_INSTALL_CHANNEL'
      || k === 'LATTICE_PROCESS_BROKER_PATH'
      || k === 'AGENTIC_OS_MODULES_OFF'
      || k === 'AGENTIC_OS_DATA'
      || k === 'AGENTIC_OS_DATA_DIR'
      || k === 'AGENTIC_OS_PORT'
      || k === 'AGENTIC_OS_CLIENT_DEV_PORT'
      || k === 'AGENTIC_OS_REPO'
      || k === 'AGENTIC_OS_LOCAL_DIR'
      || k === 'AGENTIC_OS_BACKUPS'
      || k === 'AOS_UPDATE_MARKER'
      || k === 'AOS_ISSUES_INBOX'
      || k === 'AOS_GATEWAY_DIR'
      || k === 'AOS_GATEWAY_STATUS'
      || k === 'AOS_GATEWAY_BACKEND'
    ) {
      delete clean[k];
    }
  }
  return clean;
}

async function runWorker(opts) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-fp-'));
  const dataDir = path.join(tmpRoot, 'data');
  const vaultDir = path.join(tmpRoot, 'vault');
  const localDir = path.join(tmpRoot, 'local');
  const indexesDir = path.join(tmpRoot, 'indexes');
  const worktreesDir = path.join(tmpRoot, 'worktrees');
  const attachmentsDir = path.join(tmpRoot, 'attachments');
  const backupsDir = path.join(tmpRoot, 'backups');
  const gatewayDir = path.join(tmpRoot, 'mcp');
  const issuesInbox = path.join(tmpRoot, 'issues-inbox');
  const updateMarker = path.join(tmpRoot, 'updating.json');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });

  const avoid = new Set([4870, 4890, 4920].flatMap(start => Array.from({ length: 6 }, (_, n) => start + n)));
  const port = await allocateFreePort(avoid);
  avoid.add(port);
  const clientDevPort = await allocateFreePort(avoid);

  const normCtx = {
    port,
    clientDevPort,
    pathTokens: [
      [dataDir, '<dataDir>'],
      [vaultDir, '<vaultDir>'],
      [tmpRoot, '<tmpRoot>'],
      [opts.repo, '<repo>'],
      [os.tmpdir(), '<tmpdir>'],
      [os.homedir(), '<home>'],
    ].sort((a, b) => b[0].length - a[0].length),
  };

  // Record every child process spawned during default start without changing spawn behavior.
  const spawned = [];
  const origSpawn = childProcess.spawn;
  const origExecFile = childProcess.execFile;
  const origFork = childProcess.fork;

  const recordSpawn = (kind, command, args) => {
    const exe = path.basename(String(command)).toLowerCase();
    spawned.push({
      kind,
      exe,
      args: normalizeArgShape(args, normCtx),
    });
  };

  childProcess.spawn = function wrappedSpawn(command, args, options) {
    recordSpawn('spawn', command, Array.isArray(args) ? args : []);
    return origSpawn.call(this, command, args, options);
  };
  childProcess.execFile = function wrappedExecFile(file, args, options, callback) {
    recordSpawn('execFile', file, Array.isArray(args) ? args : []);
    return origExecFile.call(this, file, args, options, callback);
  };
  childProcess.fork = function wrappedFork(modulePath, args, options) {
    recordSpawn('fork', modulePath, Array.isArray(args) ? args : []);
    return origFork.call(this, modulePath, args, options);
  };
  module.syncBuiltinESMExports();

  let service;
  try {
    // Prepare clean channel env before importing server modules.
    const clean = stripSwitchOverrides(process.env);
    for (const k of Object.keys(process.env)) {
      if (!(k in clean)) delete process.env[k];
    }
    process.env.LATTICE_INSTALL_CHANNEL = opts.channel;
    process.env.AGENTIC_OS_REPO = opts.repo;
    process.env.AGENTIC_OS_PORT = String(port);
    process.env.AGENTIC_OS_CLIENT_DEV_PORT = String(clientDevPort);
    process.env.AGENTIC_OS_DATA = dataDir;
    process.env.AGENTIC_OS_DATA_DIR = dataDir;
    process.env.AGENTIC_OS_LOCAL_DIR = localDir;
    process.env.AGENTIC_OS_BACKUPS = backupsDir;
    process.env.AOS_UPDATE_MARKER = updateMarker;
    process.env.AOS_ISSUES_INBOX = issuesInbox;
    process.env.AOS_GATEWAY_DIR = gatewayDir;
    process.env.AOS_GATEWAY_STATUS = path.join(tmpRoot, 'gateway-status.json');
    process.env.AOS_GATEWAY_BACKEND = path.join(tmpRoot, 'gateway-backend.json');
    if (opts.channel === 'v2') {
      process.env.AGENTIC_OS_MODULES_OFF = 'mcp-gateway,remote';
      process.env.AGENTIC_OS_JOIN_LINKS = 'off';
    }

    const startMod = await import(pathToFileURL(path.join(opts.repo, 'server', 'start.ts')).href);
    const appMod = await import(pathToFileURL(path.join(opts.repo, 'server', 'app.ts')).href);
    const configMod = await import(pathToFileURL(path.join(opts.repo, 'server', 'config.ts')).href);
    const flagsMod = await import(pathToFileURL(path.join(opts.repo, 'server', 'native-hosts', 'flags.ts')).href);
    const pageKeyMod = await import(pathToFileURL(path.join(opts.repo, 'server', 'lib', 'page-key.ts')).href);

    const resolvedDefaultFlags = flagsMod.readNativeHostFlags(process.env);

    const cfg = configMod.loadConfig(
      {
        host: '127.0.0.1',
        port,
        clientDevPort,
        repoRoot: opts.repo,
        dataDir,
        vaultPath: vaultDir,
        indexesDir,
        paths: {
          localDir,
          worktrees: worktreesDir,
          attachments: attachmentsDir,
          backups: backupsDir,
          gateway: gatewayDir,
          updateMarker,
          issuesInbox,
        },
      },
      { ownerOnlyData: false },
    );

    let capturedCtx;
    service = await startMod.startServer({
      config: cfg,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: resolvedDefaultFlags,
      nativeHostsOptions: { installChannel: opts.channel },
      contextFactory: (c, o) => {
        capturedCtx = appMod.createContext(c, o);
        return capturedCtx;
      },
    });

    // Introspect registered HTTP routes on a fresh app bound to the same context.
    const app = appMod.createApp(capturedCtx);
    const routes = [...new Set(app.routes.map((r) => `${r.method} ${r.path}`))].sort();

    // Authenticate against our stand-in temp dataDir's own page key (never a real data folder).
    const tempKey = pageKeyMod.readPageKey(dataDir);
    const cookieHeader = tempKey ? `${pageKeyMod.pageCookieName(port)}=${tempKey}` : '';
    const statusRes = await fetch(`http://127.0.0.1:${port}/api/native-hosts/status`, {
      headers: cookieHeader ? { cookie: cookieHeader } : {},
    });
    if (statusRes.status !== 200) {
      throw new Error(`GET /api/native-hosts/status returned HTTP ${statusRes.status}`);
    }
    const rawStatus = await statusRes.json();

    // Wait a tiny beat for any synchronous/startup files to settle, then snapshot before stop.
    const filesWritten = listFilesRecursive(dataDir);
    const processesStarted = spawned
      .map((s) => `${s.kind}:${s.exe} ${s.args.join(' ')}`.trim())
      .sort();

    const normalizedStatus = normalizeValue({
      authoritativeStore: rawStatus.authoritativeStore,
      flags: rawStatus.flags,
      providerBroker: rawStatus.providerBroker,
      tracks: Array.isArray(rawStatus.tracks)
        ? rawStatus.tracks.map((t) => ({
            id: t.id,
            state: t.state,
            switchName: t.switchName ?? null,
            summary: t.summary,
            ...(t.detail ? { detail: t.detail } : {}),
          }))
        : [],
    }, normCtx);

    const fingerprint = {
      schemaVersion: 1,
      channel: opts.channel,
      filesWritten,
      processesStarted,
      routes,
      status: normalizedStatus,
    };

    await service.stop();
    service = undefined;
    process.stdout.write(`${JSON.stringify(fingerprint, null, 2)}\n`);
  } finally {
    childProcess.spawn = origSpawn;
    childProcess.execFile = origExecFile;
    childProcess.fork = origFork;
    module.syncBuiltinESMExports();
    if (service) {
      await service.stop().catch(() => undefined);
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function diffObjects(a, b, prefix = '') {
  const diffs = [];
  if (a === b) return diffs;
  if (typeof a !== typeof b || a === null || b === null) {
    diffs.push({ path: prefix || '<root>', base: a, candidate: b });
    return diffs;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const aSet = new Set(a.map((x) => JSON.stringify(x)));
    const bSet = new Set(b.map((x) => JSON.stringify(x)));
    const removed = a.filter((x) => !bSet.has(JSON.stringify(x)));
    const added = b.filter((x) => !aSet.has(JSON.stringify(x)));
    if (removed.length || added.length) {
      diffs.push({ path: prefix || '<root>', removed, added });
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      diffs.push({ path: prefix || '<root>', base: a, candidate: b });
    }
    return diffs;
  }
  if (typeof a === 'object') {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (!(k in a)) diffs.push({ path: next, base: undefined, candidate: b[k] });
      else if (!(k in b)) diffs.push({ path: next, base: a[k], candidate: undefined });
      else diffs.push(...diffObjects(a[k], b[k], next));
    }
    return diffs;
  }
  diffs.push({ path: prefix || '<root>', base: a, candidate: b });
  return diffs;
}

function runCompare([basePath, candPath]) {
  const base = JSON.parse(fs.readFileSync(basePath, 'utf8'));
  const cand = JSON.parse(fs.readFileSync(candPath, 'utf8'));
  const diffs = diffObjects(base, cand);
  const report = {
    equal: diffs.length === 0,
    channel: { base: base.channel, candidate: cand.channel },
    diffCount: diffs.length,
    diffs,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(diffs.length === 0 ? 0 : 1);
}

function resolveTsxImport(repoDir) {
  const candidates = [
    path.join(repoDir, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs'),
    path.join(DEFAULT_REPO, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return pathToFileURL(c).href;
  }
  return 'tsx';
}

function runParent(opts) {
  const tsxImport = resolveTsxImport(opts.repo);
  const res = childProcess.spawnSync(
    process.execPath,
    ['--import', tsxImport, fileURLToPath(import.meta.url), '--worker', '--channel', opts.channel, '--repo', opts.repo],
    {
      cwd: opts.repo,
      env: stripSwitchOverrides(process.env),
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`Fingerprint worker failed (exit ${res.status}): ${detail}`);
  }
  const text = res.stdout.trim();
  const jsonStart = text.indexOf('{');
  if (jsonStart < 0) throw new Error(`Worker produced no JSON output: ${text}`);
  const parsed = JSON.parse(text.slice(jsonStart));
  const formatted = `${JSON.stringify(parsed, null, 2)}\n`;
  if (opts.out) {
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, formatted, 'utf8');
  } else {
    process.stdout.write(formatted);
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.compare) {
  runCompare(opts.compare);
} else if (opts.worker) {
  runWorker(opts).then(
    () => process.exit(0),
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
} else {
  runParent(opts);
}
