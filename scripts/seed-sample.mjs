#!/usr/bin/env node
// A seeded sample setup (upgrade plan 5.3, 2026-11-10; docs/SAMPLE-SETUP.md): an invented data folder and starter vault
// for a stand-in server, so screens that need sessions, a team and usage can be checked without anyone's real data.
//
//   node scripts/seed-sample.mjs <empty folder>
//       writes the sample there: three projects with small git repositories, a starter vault, a team of three agents
//       (made, never started), six sessions as fixture transcripts (working, waiting, finished, failed), to-dos, notes
//       and usage readings. It refuses a folder that is not empty and writes nothing outside it. At most five minutes.
//
//   node scripts/seed-sample.mjs --serve <sample folder> [--port <n>] [--minutes <m>]
//       starts a stand-in service from this checkout on that sample, on 127.0.0.1 and a free port (never 4871). It stops
//       by itself after --minutes (60 by default, at most 480), or on Ctrl+C.
//
// The work is done by server/sample/cli.ts, run with tsx from the source.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const serve = argv[0] === '--serve';
const folder = serve ? argv[1] : argv[0];
if (!folder || folder.startsWith('--')) {
  console.error('Refused: name a folder. node scripts/seed-sample.mjs <empty folder>, or --serve <sample folder>. Nothing was written.');
  process.exit(2);
}
const src = path.join(repo, 'server', 'sample', 'cli.ts');
if (!fs.existsSync(src) || !fs.existsSync(path.join(repo, 'node_modules', 'tsx'))) {
  console.error('The source or tsx is missing here; run npm install first. Nothing was written.');
  process.exit(2);
}
const minutes = Math.min(480, Math.max(1, Number(argv[argv.indexOf('--minutes') + 1]) || 60));
const args = ['--import', 'tsx', src, serve ? 'serve' : 'seed', path.resolve(folder), ...(serve ? argv.slice(2) : [])];
// the seed has five minutes; a stand-in has its own limit, and this one a minute more in case it does not stop
const run = spawnSync(process.execPath, args, { cwd: repo, stdio: 'inherit', timeout: (serve ? minutes + 1 : 5) * 60_000, windowsHide: true });
if (run.error) console.error(`seed-sample: ${run.error.message}`);
process.exit(run.status ?? 1);
