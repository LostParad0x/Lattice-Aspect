// Exports authoritative SQLite shared rooms and Team Workspaces back to a verified rooms/rooms.json
// so LATTICE_NATIVE_ROOMS_SQLITE can be switched OFF safely without leaving rooms read-only.
//
//   node scripts/export-sqlite-rooms.mjs [--data-dir <folder>] [--json]
//
// (No #! line: tests import this file, and Vitest does not strip a #! line that ends in CRLF.)
//
// Loads the app's own verified exporter (`server/orchestration/rooms-storage.ts` via tsx, else the built
// `dist/server/server/orchestration/rooms-storage.js`). Reads no credentials and talks to no network.
// If Lattice Aspect is running and holds the SQLite writer lock, stop the service first or invoke
// POST /api/rooms/export-sqlite from the running Lattice Aspect page.
//
// Exit codes: 0 verified export completed; 1 export refused or verification failed; 2 invalid arguments or missing runtime.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadRoomsStorage() {
  const src = path.join(REPO_ROOT, 'server', 'orchestration', 'rooms-storage.ts');
  if (fs.existsSync(src)) {
    try {
      const { tsImport } = await import('tsx/esm/api');
      return await tsImport(pathToFileURL(src).href, import.meta.url);
    } catch { /* no tsx here: fall back to built server */ }
  }
  const built = path.join(REPO_ROOT, 'dist', 'server', 'server', 'orchestration', 'rooms-storage.js');
  if (fs.existsSync(built)) {
    return await import(pathToFileURL(built).href);
  }
  return undefined;
}

export function parseArgs(argv, env = process.env) {
  const out = { dataDir: undefined, json: false, help: false, problem: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      out.help = true;
    } else if (a === '--json') {
      out.json = true;
    } else if (a === '--data-dir') {
      const next = argv[++i];
      if (!next || !next.trim()) out.problem = '--data-dir requires a folder path.';
      else out.dataDir = path.resolve(next);
    } else if (a.startsWith('--')) {
      out.problem = `Unknown option ${a}.`;
    } else if (!out.dataDir) {
      out.dataDir = path.resolve(a);
    } else {
      out.problem = 'Specify at most one data folder.';
    }
  }
  if (!out.dataDir) {
    const fromEnv = env.AGENTIC_OS_DATA_DIR?.trim();
    out.dataDir = fromEnv ? path.resolve(fromEnv) : path.join(REPO_ROOT, 'data');
  }
  return out;
}

export async function runExportCli(argv, io = { log: console.log, error: console.error }, env = process.env) {
  const parsed = parseArgs(argv, env);
  if (parsed.help) {
    io.log('Usage: node scripts/export-sqlite-rooms.mjs [--data-dir <folder>] [--json]');
    return 0;
  }
  if (parsed.problem) {
    io.error(parsed.problem);
    return 2;
  }
  const storage = await loadRoomsStorage();
  if (!storage || typeof storage.exportSqliteRoomsToJson !== 'function') {
    io.error('Could not load Lattice Aspect rooms storage module (install dependencies or build first). Nothing was changed.');
    return 2;
  }
  try {
    const result = storage.exportSqliteRoomsToJson(parsed.dataDir);
    if (parsed.json) {
      io.log(JSON.stringify({ ok: true, ...result }));
    } else {
      io.log(`Exported and verified SQLite rooms to ${result.roomsJsonPath}`);
      io.log(`  rooms: ${result.roomsCount}, messages: ${result.messagesCount}, deliveries: ${result.deliveriesCount}, teams: ${result.teamsCount}, tasks: ${result.tasksCount}`);
      io.log(`  sha256: ${result.sha256}`);
      if (result.backupPath) io.log(`  backup: ${result.backupPath}`);
    }
    return 0;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERROR';
    const message = error instanceof Error ? error.message : String(error);
    const hint = code === 'WRITER_LOCKED'
      ? ' Stop the running Lattice Aspect service first, or trigger POST /api/rooms/export-sqlite from the running page.'
      : '';
    if (parsed.json) {
      io.error(JSON.stringify({ ok: false, code, error: `${message}${hint}` }));
    } else {
      io.error(`Export refused (${code}): ${message}${hint}`);
    }
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runExportCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
