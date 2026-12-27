// Files new issues to the Agentic OS Issues board from a session outside the app: a Claude Code, Codex or Cursor session in
// a terminal (2026-11-20; the owner: "Yes, build it"; docs/issues/MAINTAINERS.md, "The issues drop folder").
//
//   node scripts/file-issues.mjs <file> [--wait <seconds>] [--inbox <folder>]
//
// (No #! line: tests import this file, and Vitest does not strip a #! line that ends in CRLF.)
//
// <file> is an issue import file (format "agentic-os-issues-import", version 1; docs/issues/example.aos-issues.json). It is
// checked first with the app's own validator (shared/issue-import.ts), so a file the app would refuse whole is refused here,
// with the reasons, and nothing is dropped; items that are invalid are listed and the valid ones still go. Then it is written
// into the issues drop folder under a temporary name and renamed, so the app never reads it half-written, under a name of its
// own (the file's name, a time and a random part), and the script says where the result will appear. With --wait it waits
// (at most 600 seconds) for that result and prints it.
//
// The drop folder: --inbox <folder>, else AOS_ISSUES_INBOX (a full path), else <home>/.agentic-os/issues-inbox, as the app
// works it out (server/lib/user-paths.ts). Never the app's data folder. It reads no key, talks to no port and changes nothing
// else: the app reads the folder itself, at its start and every minute while the drop folder is switched on (Settings ›
// Issues and Releases), and files only new issues, each marked as filed through the drop folder, and the blocking links
// their items name (`blockedBy`: refs of other items in the same file); it links only issues it files in the same pass.
//
// Exit codes: 0 dropped (with --wait: and the result arrived, the file read); 1 refused here, nothing dropped; 2 the file
// could not be read or the folder written, or the arguments are wrong; 3 (with --wait) the app refused the whole file;
// 4 (with --wait) no result within the time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUFFIX = '.aos-issues.json';
const RESULT = '.result.json';
const MAX_WAIT = 600;
const MAX_BYTES = 2 * 1024 * 1024;

/** The drop folder, worked out as the app works it out. */
export function inboxFolder(env = process.env, home = os.homedir()) {
  const named = env.AOS_ISSUES_INBOX;
  return named && named.trim() && path.isAbsolute(named) ? path.resolve(named) : path.join(home, '.agentic-os', 'issues-inbox');
}

/** The name it is dropped as: the file's own name made safe, a time and a random part, so the result is found by it alone. */
export function dropName(file, now = new Date()) {
  const base = path.basename(file).replace(/\.aos-issues\.json$/i, '').replace(/\.json$/i, '');
  const stem = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').replace(/-{2,}/g, '-').slice(0, 60).replace(/[.-]+$/, '') || 'issues';
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  return `${stem}-${stamp}-${randomBytes(3).toString('hex')}${SUFFIX}`;
}

/** The app's own validator: from the source with tsx, else from the built app (dist/). */
async function loadValidator() {
  const src = path.join(repo, 'shared', 'issue-import.ts');
  if (fs.existsSync(src)) {
    try {
      const { tsImport } = await import('tsx/esm/api');
      return await tsImport(pathToFileURL(src).href, import.meta.url);
    } catch { /* no tsx here: the built app, below */ }
  }
  const built = path.join(repo, 'dist', 'server', 'shared', 'issue-import.js');
  if (fs.existsSync(built)) return import(pathToFileURL(built).href);
  return undefined;
}

function args(argv) {
  const out = { file: undefined, wait: 0, inbox: undefined, problem: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--wait') { const n = Number(argv[++i]); if (!Number.isFinite(n) || n < 0) out.problem = '--wait takes a number of seconds.'; else out.wait = Math.min(MAX_WAIT, Math.round(n)); }
    else if (a === '--inbox') { const v = argv[++i]; if (!v) out.problem = '--inbox takes a folder.'; else out.inbox = path.resolve(v); }
    else if (a.startsWith('--')) out.problem = `Unknown option ${a}.`;
    else if (!out.file) out.file = path.resolve(a);
    else out.problem = 'One file at a time.';
  }
  if (!out.file && !out.problem) out.problem = 'Name the issue import file: node scripts/file-issues.mjs <file> [--wait <seconds>] [--inbox <folder>]';
  return out;
}

/** The result the app wrote for this drop, when there is one: in done/ or refused/, named after the dropped file. */
function findResult(inbox, dropped) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mine = new RegExp(`^\\d{8}-\\d{6}-${esc(dropped.slice(0, -SUFFIX.length))}(-\\d+)?${esc(RESULT)}$`);
  for (const sub of ['done', 'refused']) {
    let names = [];
    try { names = fs.readdirSync(path.join(inbox, sub)); } catch { continue; }
    for (const n of names.filter((x) => mine.test(x)).sort()) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(inbox, sub, n), 'utf8'));
        if (r && r.file === dropped) return { path: path.join(inbox, sub, n), result: r };
      } catch { /* being written: looked at again next second */ }
    }
  }
  return undefined;
}

async function main(argv) {
  const a = args(argv);
  if (a.problem) { console.error(a.problem); return 2; }
  const inbox = a.inbox ?? inboxFolder();
  const data = path.join(repo, 'data');
  if (path.resolve(inbox).toLowerCase().startsWith(data.toLowerCase() + path.sep) || path.resolve(inbox).toLowerCase() === data.toLowerCase()) { console.error(`The drop folder is never the app's data folder (${data}). Nothing was dropped.`); return 1; }
  let st;
  try { st = fs.statSync(a.file); } catch (e) { console.error(`${a.file} could not be read (${e.code ?? e.message}).`); return 2; }
  if (!st.isFile()) { console.error(`${a.file} is not a file.`); return 2; }
  if (st.size > MAX_BYTES + 16) { console.error(`The file is ${st.size} bytes; an issue import file is at most ${MAX_BYTES} bytes (2 MB). Split it. Nothing was dropped.`); return 1; }
  const text = fs.readFileSync(a.file, 'utf8');
  const lib = await loadValidator();
  if (!lib) { console.error('The app\'s validator could not be loaded here (no tsx and no built app). Run npm install in the repository. Nothing was dropped.'); return 2; }
  const v = lib.validateIssueImport(text, []);
  if (v.problems.length) { console.error(`Refused, nothing dropped:\n${v.problems.map((p) => `  - ${p}`).join('\n')}`); return 1; }
  if (!v.head.project.id && !v.head.project.name) { console.error('Refused, nothing dropped: the file names no project ("project": { "id" or "name" }); the app matches it to a registered project.'); return 1; }
  const valid = v.items.filter((i) => i.issue), invalid = v.items.filter((i) => !i.issue);
  if (!valid.length) { console.error(`Refused, nothing dropped: no item in the file can be filed.\n${invalid.slice(0, 20).map((i) => `  - item ${i.index + 1}${i.ref ? ` (${i.ref})` : ''}: ${i.problems.join(' ')}`).join('\n')}`); return 1; }
  if (invalid.length) console.log(`${invalid.length} item${invalid.length === 1 ? '' : 's'} will not be filed:\n${invalid.slice(0, 20).map((i) => `  - item ${i.index + 1}${i.ref ? ` (${i.ref})` : ''}: ${i.problems.join(' ')}`).join('\n')}${invalid.length > 20 ? `\n  and ${invalid.length - 20} more` : ''}`);
  const name = dropName(a.file);
  const tmp = path.join(inbox, `${name}.tmp`), final = path.join(inbox, name);
  try {
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, final);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing more to do */ }
    console.error(`The file could not be written into ${inbox} (${e.code ?? e.message}). Nothing was dropped.`);
    return 2;
  }
  const stem = name.slice(0, -SUFFIX.length);
  console.log(`Dropped ${valid.length} issue${valid.length === 1 ? '' : 's'} for "${v.head.project.name ?? v.head.project.id}" as ${final}.`);
  console.log('Lattice Aspect reads the drop folder at its start and every minute while it runs and the drop folder is on (Settings > Issues and Releases).');
  console.log(`The result will be ${path.join(inbox, 'done', `<time>-${stem}${RESULT}`)} (in refused instead if the whole file is refused).`);
  if (!a.wait) return 0;
  const until = Date.now() + a.wait * 1000;
  for (;;) {
    const found = findResult(inbox, name);
    if (found) {
      const r = found.result;
      console.log(`Result: ${found.path}`);
      console.log(r.summary ?? '');
      for (const x of r.added ?? []) console.log(`  filed ${x.key} (${x.ref})`);
      for (const x of r.likelyDuplicates ?? []) console.log(`  not filed, likely duplicate of ${(x.of ?? []).map((o) => o.key).join(', ')}: ${x.ref}`);
      for (const x of r.invalid ?? []) console.log(`  invalid ${x.ref ?? `item ${x.index + 1}`}: ${(x.reasons ?? []).join(' ')}`);
      if (r.links) console.log(`  blocking links: ${r.links.made ?? 0} made, ${(r.links.notMade ?? []).length} not made`);
      for (const x of r.links?.notMade ?? []) console.log(`  link not made, ${x.key || x.ref} blocked by ${x.blockedBy}: ${x.reason}`);
      return r.outcome === 'refused' ? 3 : 0;
    }
    if (Date.now() >= until) { console.error(`No result within ${a.wait} seconds. The file stays in the drop folder and is read when Lattice Aspect next reads it.`); return 4; }
    await sleep(Math.min(1000, Math.max(50, until - Date.now())));
  }
}

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && same(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e?.stack ?? String(e)); process.exitCode = 2; });
}
