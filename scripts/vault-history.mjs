#!/usr/bin/env node
// The vault's history at the command line (upgrade plan 2.0, 2026-11-10): what the app kept before it changed each
// vault note, and putting it back.
//
//   node scripts/vault-history.mjs list    --vault <path> [--note <rel>] [--json]
//   node scripts/vault-history.mjs show    --vault <path> --note <rel> --version <id> [--raw]
//   node scripts/vault-history.mjs restore --vault <path> --note <rel> --version <id> [--apply]
//   node scripts/vault-history.mjs restore --vault <path> --since <time> [--apply]
//   node scripts/vault-history.mjs recover --vault <path> [--apply] [--repair]
//
// It refuses to run without --vault <path>. restore and recover are dry runs unless --apply is given. --history <dir>
// names the history store (default: the app's own, <data>/vault-history). The work is done by
// server/vault/history-cli.ts, run here with tsx from the source, or from the built app (dist/) when there is no tsx.
// One process, for at most ten minutes.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const at = argv.indexOf('--vault');
if (at < 0 || !argv[at + 1] || argv[at + 1].startsWith('--')) {
  console.error('Refused: name the vault with --vault <path>. Nothing was read or changed.');
  process.exit(2);
}
const src = path.join(repo, 'server', 'vault', 'history-cli.ts');
const built = path.join(repo, 'dist', 'server', 'server', 'vault', 'history-cli.js');
const args = fs.existsSync(src) && fs.existsSync(path.join(repo, 'node_modules', 'tsx')) ? ['--import', 'tsx', src, ...argv] : fs.existsSync(built) ? [built, ...argv] : undefined;
if (!args) {
  console.error('Neither the source with tsx nor the built app (dist/) is here; run npm install or npm run build first.');
  process.exit(2);
}
const run = spawnSync(process.execPath, args, { cwd: repo, stdio: 'inherit', timeout: 10 * 60_000, windowsHide: true });
if (run.error) console.error(`vault-history: ${run.error.message}`);
process.exit(run.status ?? 1);
