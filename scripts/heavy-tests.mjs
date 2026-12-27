#!/usr/bin/env node
// Makes scripts/heavy-tests.json, the test files the fast tier leaves out (upgrade plan 1.3, 2026-11-10), from a full
// run's timing report:
//
//   node scripts/check-isolated.mjs --timings C:\Temp\timings.json
//   node scripts/heavy-tests.mjs C:\Temp\timings.json [--share 0.75] [--write]
//
// The heavy files are the slowest ones that together hold `share` of the time the workers spent (0.75 unless given).
// Without --write it only prints the list it would write and what the fast tier would be left with. A report from a
// fast run is refused, since it has no time for the files that run left out. A test file the report does not know (a
// new one) is not in the list, so it runs in the fast tier until a later report says it is heavy.
//
// Between full runs (2026-11-25), a fast run's own report moves that tier's slowest files out, keeping the list as it is:
//
//   node scripts/check-fast.mjs --tests-only --minutes 20 --timings C:\Temp\fast-timings.json
//   node scripts/heavy-tests.mjs C:\Temp\fast-timings.json --from-fast [--left 1000] [--write]
//
// It adds the slowest files until the tier is left with --left seconds of work for its workers (1000 unless given: under half of check:fast's 12 minutes for its 3 workers).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const listFile = path.join(repo, 'scripts', 'heavy-tests.json');
const argv = process.argv.slice(2);
const shareAt = argv.indexOf('--share'), share = shareAt >= 0 ? Number(argv[shareAt + 1]) : 0.75;
const leftAt = argv.indexOf('--left'), leftWanted = leftAt >= 0 ? Number(argv[leftAt + 1]) : 1000;
const fromFast = argv.includes('--from-fast');
const reportFile = argv.find((a, i) => !a.startsWith('--') && !(shareAt >= 0 && i === shareAt + 1) && !(leftAt >= 0 && i === leftAt + 1));
const stop = (message) => { console.error(message); process.exit(1); };
if (!reportFile) stop('Name a timing report: node scripts/heavy-tests.mjs <report.json> [--share 0.75] [--write], or <fast report.json> --from-fast [--left 1000] [--write]');
if (!(share > 0 && share < 1)) stop('--share is a part of the whole, between 0 and 1 (0.75 is three quarters of the time).');
if (!(leftWanted > 0)) stop('--left is the seconds of work the fast tier is left with, above 0 (1000 unless given).');

const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
const files = [...(report.files ?? [])].filter((f) => typeof f?.file === 'string' && Number.isFinite(f.seconds)).sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file));
if (!files.length) stop(`${reportFile} lists no test files.`);
const failed = files.filter((f) => f.state !== 'passed' && f.state !== 'skipped');
if (fromFast) addFromFast();
if (failed.length) stop(`${failed.length} test file${failed.length === 1 ? '' : 's'} did not pass in that run (${failed.slice(0, 3).map((f) => f.file).join(', ')}), so its times are not a measure. Use a report from a run that passed.`);
// a fast run's report has no time for the files that run left out
const prior = fs.existsSync(listFile) ? JSON.parse(fs.readFileSync(listFile, 'utf8')) : {};
const before = prior.files ?? [];
// The files the fast tier always runs, however long a full run says they take (review of 2026-11-11: a guard too important to
// leave to the full check, such as each runtime's network and tool policy). Kept from the list as it is when it is made again;
// edit that one list by hand to change it.
const alwaysFast = Array.isArray(prior.alwaysFast) ? prior.alwaysFast.filter((f) => typeof f === 'string') : [];
const known = new Set(files.map((f) => f.file));
const missing = before.filter((f) => !known.has(f.file) && fs.existsSync(path.join(repo, f.file)));
if (missing.length) stop(`That report is not from a full run: it has no time for ${missing.length} of the files the list names now (${missing.slice(0, 3).map((f) => f.file).join(', ')}). Use node scripts/check-isolated.mjs --timings.`);

const round = (n) => Math.round(n * 10) / 10;
const all = files.reduce((sum, f) => sum + f.seconds, 0);
const heavy = [];
let held = 0;
for (const f of files) {
  if (held >= all * share) break;
  if (alwaysFast.includes(f.file)) continue;
  heavy.push({ file: f.file, seconds: round(f.seconds) });
  held += f.seconds;
}
const left = files.length - heavy.length, workers = report.workers ?? null;
const head = {
  about: 'The test files npm run check:fast leaves out: the slowest ones of a full run, with the seconds a worker spent on each. Made by scripts/heavy-tests.mjs; do not edit by hand, except alwaysFast: files the fast tier always runs, however long they take, kept when the list is made again.',
  measured: String(report.at ?? '').slice(0, 10),
  workers,
  share,
  alwaysFast,
  allFiles: files.length,
  allSeconds: round(all),
  heavyFiles: heavy.length,
  heavySeconds: round(held),
  leftFiles: left,
  leftSeconds: round(all - held),
};
const text = `${JSON.stringify(head, null, 1).replace(/\n}$/, '')},\n "files": [\n${heavy.map((f) => `  ${JSON.stringify(f)}`).join(',\n')}\n ]\n}\n`;

console.log(`${files.length} test files took the workers ${round(all)} s${workers ? ` (${workers} workers` : ' ('}${report.wallSeconds ? `, ${round(report.wallSeconds / 60)} min on the clock)` : ')'}.`);
console.log(`The ${heavy.length} slowest hold ${round(held)} s (${Math.round((held / all) * 100)}%); the slowest of them took ${heavy[0].seconds} s and the fastest ${heavy[heavy.length - 1].seconds} s.`);
console.log(`The fast tier is left ${left} files and ${round(all - held)} s of work; the slowest of those took ${round(files[heavy.length]?.seconds ?? 0)} s.`);
const was = new Set(before.map((f) => f.file)), now = new Set(heavy.map((f) => f.file));
const added = heavy.filter((f) => !was.has(f.file)), dropped = before.filter((f) => !now.has(f.file));
if (before.length) console.log(`Against the list as it is: ${added.length} added${added.length ? ` (${added.map((f) => f.file).join(', ')})` : ''}, ${dropped.length} dropped${dropped.length ? ` (${dropped.map((f) => f.file).join(', ')})` : ''}.`);
if (argv.includes('--write')) {
  fs.writeFileSync(listFile, text);
  console.log(`Written: ${path.relative(repo, listFile)}`);
} else {
  console.log(`\n${text}\nNot written. Add --write to replace ${path.relative(repo, listFile)}.`);
}

/**
 * --from-fast (2026-11-25): between full runs the fast tier grows, because a new test file runs there until a full run
 * says it is heavy; by 2026-11-24 it held 706 files and no longer finished inside check:fast's limit. A fast run's own
 * report is enough to move its slowest files out. The list is kept as it is, and the slowest files of that run are added
 * until the tier is left with --left seconds of work. A file that did not pass is never added: its time is not a measure.
 * The next full run's report makes the whole list again.
 */
function addFromFast() {
  const r1 = (n) => Math.round(n * 10) / 10;
  if (!fs.existsSync(listFile)) stop(`${path.relative(repo, listFile)} does not exist yet: make it from a full run's report first.`);
  const prior = JSON.parse(fs.readFileSync(listFile, 'utf8'));
  const before = prior.files ?? [], listed = new Set(before.map((f) => f.file));
  const ranHeavy = files.filter((f) => listed.has(f.file));
  if (ranHeavy.length) stop(`That report is from a full run (it has times for ${ranHeavy.length} of the files the list leaves out): use it without --from-fast.`);
  const alwaysFast = Array.isArray(prior.alwaysFast) ? prior.alwaysFast.filter((f) => typeof f === 'string') : [];
  const notPassed = new Set(failed.map((f) => f.file));
  const all = files.reduce((sum, f) => sum + f.seconds, 0), at = String(report.at ?? '').slice(0, 10);
  const added = [];
  let moved = 0;
  for (const f of files) {
    if (all - moved <= leftWanted) break;
    if (alwaysFast.includes(f.file) || notPassed.has(f.file)) continue;
    added.push({ file: f.file, seconds: r1(f.seconds), added: at });
    moved += f.seconds;
  }
  const head = { ...prior };
  delete head.files;
  head.fastRun = { about: 'Files added between full runs from a fast run\'s report (node scripts/heavy-tests.mjs <fast report> --from-fast): each carries the day it was added. The next full run\'s report makes the whole list again.', measured: at, workers: report.workers ?? null, files: files.length, seconds: r1(all), added: added.length, addedSeconds: r1(moved), leftFiles: files.length - added.length, leftSeconds: r1(all - moved) };
  const list = [...before, ...added];
  const text = `${JSON.stringify(head, null, 1).replace(/\n}$/, '')},\n "files": [\n${list.map((f) => `  ${JSON.stringify(f)}`).join(',\n')}\n ]\n}\n`;
  console.log(`The fast run's ${files.length} test files took the workers ${r1(all)} s${report.workers ? ` (${report.workers} workers` : ' ('}${report.wallSeconds ? `, ${r1(report.wallSeconds / 60)} min on the clock)` : ')'}.`);
  if (failed.length) console.log(`${failed.length} did not pass and ${failed.length === 1 ? 'is' : 'are'} never added, since ${failed.length === 1 ? 'its time is' : 'their times are'} not a measure: ${failed.slice(0, 5).map((f) => f.file).join(', ')}.`);
  if (!added.length) console.log(`The tier is already at or under ${leftWanted} s of work: nothing to add.`);
  else console.log(`${added.length} added, holding ${r1(moved)} s; the slowest took ${added[0].seconds} s and the fastest ${added[added.length - 1].seconds} s:\n${added.map((f) => `  ${String(f.seconds).padStart(6)} s  ${f.file}`).join('\n')}`);
  console.log(`The fast tier is left ${files.length - added.length} files and ${r1(all - moved)} s of work; the list leaves out ${list.length} files in all.`);
  if (argv.includes('--write') && added.length) {
    fs.writeFileSync(listFile, text);
    console.log(`Written: ${path.relative(repo, listFile)}`);
  } else if (added.length) console.log(`\nNot written. Add --write to replace ${path.relative(repo, listFile)}.`);
  process.exit(0);
}
