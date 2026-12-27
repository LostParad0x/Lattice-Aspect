/**
 * The one download the estimator measurements may make (2026-11-24, docs/research/model-intelligence-estimator-measurement-plan-2026-11-24.md,
 * Group B; approved by the owner for ONE plain dense reference model). It goes through the app's own set download
 * (ModelLibrary.startSet: the address built from the repository, the pinned commit and the path; the SHA-256 from
 * Hugging Face's file list checked; nothing overwritten) with a scratch data folder, so the app's own data folder is never
 * read or written. One process, one file, a hard time limit.
 *
 *   npx tsx scripts/measure-estimator-fetch.mts --repo <owner/name> --file <name.gguf> --folder <library folder> [--revision <40 hex>] [--look] [--minutes 30]
 *
 * --look asks for the file list only and prints what would be fetched (commit, gated, licence, size, SHA-256), fetching
 * nothing. Without it, the file is fetched at the commit given (or the one the list pins) into <folder>\<owner>--<name>\.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelLibrary } from '../server/local/models.js';
import { hubFiles } from '../server/local/hub.js';

const argv = process.argv.slice(2);
const opt = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const repo = opt('--repo'), file = opt('--file'), folder = opt('--folder'), revision = opt('--revision'), look = argv.includes('--look');
const minutes = Number(opt('--minutes') ?? 30);
if (!repo || !file || !folder) { console.error('Give --repo, --file and --folder.'); process.exit(2); }
if (!Number.isFinite(minutes) || minutes < 1 || minutes > 30) { console.error('--minutes is 1 to 30.'); process.exit(2); }

// the hard limit: whatever is in flight, the process ends (a part file stays, which a later set resumes or a person removes)
const deadline = setTimeout(() => { console.error(`Stopped: the ${minutes}-minute limit passed.`); process.exit(3); }, minutes * 60_000);

const listing = await hubFiles(repo, revision);
const entry = listing.files.find((f) => f.path === file);
console.log(JSON.stringify({ repo: listing.repo, commit: listing.sha, gated: listing.gated, licence: listing.licence, file: entry ?? null, gguf: (listing as unknown as { gguf?: unknown }).gguf ?? null }, null, 1));
if (listing.gated) { console.error('The repository is gated: nothing is fetched.'); process.exit(1); }
if (!entry || !entry.bytes || !entry.sha256) { console.error(`${file} is not in the list with a size and a SHA-256: nothing is fetched.`); process.exit(1); }
if (entry.bytes > 9 * 1024 ** 3) { console.error(`${file} is ${entry.bytes} bytes, over the 9 GB the approval allows: nothing is fetched.`); process.exit(1); }
if (look) { clearTimeout(deadline); process.exit(0); }

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-estimator-fetch-'));
const lib = new ModelLibrary({ dataDir: scratch });
lib.addFolder(folder);
const started = Date.now();
let view = await lib.startSet({ repo: listing.repo, revision: listing.sha, files: [{ path: entry.path, bytes: entry.bytes, sha256: entry.sha256 }], folder });
let lastPrint = 0;
while (view.state === 'running') {
  await new Promise((r) => setTimeout(r, 2000));
  view = lib.setView()!;
  if (Date.now() - lastPrint > 15_000) { lastPrint = Date.now(); console.log(`${((view.doneBytes / view.totalBytes) * 100).toFixed(1)} % of ${view.totalBytes} bytes, ${((Date.now() - started) / 1000).toFixed(0)} s`); }
}
console.log(JSON.stringify({ state: view.state, detail: view.detail ?? null, dir: view.dir, files: view.files, seconds: (Date.now() - started) / 1000 }, null, 1));
fs.rmSync(scratch, { recursive: true, force: true });
clearTimeout(deadline);
process.exit(view.state === 'done' ? 0 : 1);
