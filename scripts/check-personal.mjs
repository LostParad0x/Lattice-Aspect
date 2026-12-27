// Keeps the repository free of one person's PC, accounts and network (upgrade plan 5.1, 2026-11-10; docs/SCRUB.md).
//
//   node scripts/check-personal.mjs
//
// (No #! line: tests import this file, and Vitest does not strip a #! line that ends in CRLF.)
//
// Every file git tracks, and every new file it does not ignore, is read and matched against DENY below: a short list of
// the KINDS of value the 2026-11-10 scrub found and removed (a user-profile path with a real user name, a tailnet name, a
// Tailscale login, a personal mailbox, a tailnet or home-network address, an account id in an app's folder). The list is
// patterns only, never anyone's actual values: a value that belongs to one person has no place in this file either.
// A binary file is read too (as Latin-1 and as UTF-16), so a machine cache that names a user folder is caught.
// It exits 1 and names each file and line (never the value) when something matches, and 0 when nothing does.
// `npm run lint` runs it, so the fast check and the full check both do. It also runs scripts/runtime-names.mjs, which
// fails when a string the app shows or tells an agent (never a comment) names the first owner's own setup.
//
// Placeholders are allowed on purpose: example.ts.net, example.com, example.org, users.noreply.github.com, the reserved
// .example, .invalid, .test and .localhost names, user folders named you, someone, example and the like, 100.64.x.x for
// a tailnet address, 192.168.0.x or 192.168.1.x for a home network, and ids a test made up (bc-11111111-...).
// A copy that is not a git checkout (the share packet) has nothing to check, and says so.
//
// Values that are one person's own (a name, an account, a folder) belong in a private list outside the repository: set
// AOS_PERSONAL_DENY to a text file with one value per line (# starts a comment). Each is matched as plain text, whole
// word, any letter case, and reported as "a value from the private deny list". scripts/share.mjs reads the same file.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** User folder names that are placeholders, not people. */
const PLACEHOLDER_USERS = ['you', 'me', 'someone', 'user', 'username', 'example', 'owner', 'name', 'private', 'public', 'default', 'all', 'test'];
export const placeholderUser = (name) => name.length < 2 || PLACEHOLDER_USERS.includes(name.toLowerCase());
/** Mail domains that are nobody's: the example domains, GitHub's no-reply addresses and the reserved names. */
export const placeholderDomain = (domain) => /(?:^|\.)(?:example\.(?:com|org|net)|users\.noreply\.github\.com)$/i.test(domain) || /(?:^|\.)(?:example|invalid|test|localhost)$/i.test(domain);
/** An id a test made up: its first group is one character repeated, such as 11111111. */
const synthetic = (group) => /^(.)\1{7}$/.test(group);
const SEP = String.raw`(?:\\{1,2}|/)`;
const UUID_TAIL = '-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * The deny-list. Each entry: an id, what kind of value it is (said in the report instead of the value), the pattern, an
 * optional test that lets a match through as a placeholder, and an optional test of which files it applies to.
 */
export const DENY = [
  {
    id: 'user-path',
    kind: 'a path under a user profile with a real user name',
    re: new RegExp(String.raw`(?:\b[A-Za-z]:|(?<![\w.])/[a-z])${SEP}Users${SEP}([A-Za-z0-9._-]+)`, 'gi'),
    allow: (m) => placeholderUser(m[1]),
  },
  {
    id: 'tailnet-name',
    kind: 'a tailnet machine or tailnet name',
    re: /\b(?:[a-z0-9-]+\.)+ts\.net(?!\.?[a-z0-9-])/gi,
    allow: (m) => /(?:^|\.)(?:example|tailnet)\.ts\.net$/i.test(m[0]),
  },
  {
    id: 'tailnet-id',
    kind: 'a tailnet id',
    re: /\btail[0-9a-f]{4,}\b/gi,
  },
  {
    id: 'login',
    kind: 'a Tailscale login of an account at a sign-in provider',
    re: /\b([A-Za-z0-9._-]+)@(?:github|passkey|google|microsoft|apple)\b(?![.\w-])/gi,
    allow: (m) => placeholderUser(m[1]),
  },
  {
    id: 'email',
    kind: 'an e-mail address outside the example domains',
    re: /\b[A-Za-z0-9][A-Za-z0-9._%+-]*@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,6})(?![A-Za-z0-9-]|\.[A-Za-z0-9])/g,
    allow: (m) => placeholderDomain(m[1]),
    // licences and package metadata carry other authors' addresses
    files: (f) => f !== 'THIRD_PARTY_NOTICES.md' && f !== 'package-lock.json',
  },
  {
    id: 'cgnat',
    kind: 'a tailnet (CGNAT) address outside the 100.64.x.x examples',
    re: /\b100\.(?:6[5-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}\b/g,
  },
  {
    id: 'lan',
    kind: 'a home-network address outside the 192.168.0.x and 192.168.1.x examples',
    re: /\b192\.168\.(?:[2-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5])\.[0-9]{1,3}\b/g,
  },
  {
    id: 'account-folder',
    kind: 'an account id in an app\'s per-account folder',
    re: new RegExp(String.raw`(?:claude-code-sessions|local-agent-mode-sessions)${SEP}([0-9a-f]{8})${UUID_TAIL}`, 'gi'),
    allow: (m) => synthetic(m[1]),
  },
  {
    id: 'computer-name',
    kind: 'a Windows computer name of the form Windows gives a new PC',
    re: /\b(?:DESKTOP|LAPTOP)-[A-Z0-9]{7}\b/g,
  },
  {
    id: 'cloud-agent',
    kind: 'a cloud agent id in someone\'s account',
    re: new RegExp(String.raw`\bbc-([0-9a-f]{8})${UUID_TAIL}\b`, 'gi'),
    allow: (m) => synthetic(m[1]),
  },
];

const PRIVATE_KIND = 'a value from the private deny list';
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The private list AOS_PERSONAL_DENY names, as patterns: none when it is unset or cannot be read. */
export function privateDeny(env = process.env) {
  const file = env.AOS_PERSONAL_DENY;
  if (!file) return [];
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((v) => ({ id: 'private', kind: PRIVATE_KIND, re: new RegExp(`(?<![A-Za-z0-9])${escape(v)}(?![A-Za-z0-9])`, 'gi') }));
}

/** Every hit in one text: its id, kind and line, never the value. */
export function personalHits(text, file = '', extra = []) {
  const hits = [];
  for (const { id, kind, re, allow, files } of [...DENY, ...extra]) {
    if (files && !files(file)) continue;
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) if (!allow?.(m)) hits.push({ id, kind, line: text.slice(0, m.index).split('\n').length });
  }
  return hits.sort((a, b) => a.line - b.line);
}

/** What a file says, as text: a binary one's bytes read as Latin-1 and as UTF-16 too, so a cache's strings are read. */
export function readable(buffer) {
  if (!buffer.subarray(0, 8192).includes(0)) return [buffer.toString('utf8')];
  return [buffer.toString('latin1'), buffer.toString('utf16le'), buffer.subarray(1).toString('utf16le')];
}

const MAX_BYTES = 8 * 1024 * 1024;

/** The files the check reads: tracked ones, and new ones git does not ignore, that still exist in the working tree. */
export function filesToCheck(root = repo) {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000, windowsHide: true });
  return [...new Set(out.split('\0').filter(Boolean))].filter((f) => { try { return fs.statSync(path.join(root, f)).isFile(); } catch { return false; } });
}

export function checkTree(root = repo, env = process.env) {
  const extra = privateDeny(env);
  const problems = [];
  let read = 0;
  for (const file of filesToCheck(root)) {
    const abs = path.join(root, file);
    if (fs.statSync(abs).size > MAX_BYTES) continue;
    read++;
    const seen = new Set();
    for (const text of readable(fs.readFileSync(abs))) {
      for (const h of personalHits(text, file, extra)) {
        const key = `${h.line}:${h.id}`;
        if (!seen.has(key)) { seen.add(key); problems.push({ file, line: h.line, kind: h.kind }); }
      }
    }
  }
  return { read, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!fs.existsSync(path.join(repo, '.git'))) { console.log('check-personal: not a git checkout, nothing to check.'); process.exit(0); }
  const { read, problems } = checkTree();
  // and the second half (2026-11-26): no string the app shows or tells an agent names the first owner's own setup (his
  // name, his agents' callsigns, his other projects, his folders), comments aside (scripts/runtime-names.mjs)
  let shown = [];
  try { shown = (await import('./runtime-names.mjs')).checkRuntimeNames(repo).found; } catch (error) {
    // a copy of this file alone (its own test) has neither that file nor the TypeScript parser beside it
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    console.log('check-personal: scripts/runtime-names.mjs or its parser is not here, so the strings the app shows were not read.');
  }
  if (problems.length) {
    console.error(`check-personal: ${problems.length} line(s) in ${new Set(problems.map((p) => p.file)).size} file(s) hold a value that names one person's PC, account or network:`);
    for (const p of problems) console.error(`  ${p.file}:${p.line}: ${p.kind}`);
    console.error('Replace each with a placeholder (a name under example.ts.net, an address at example.com, C:\\Users\\you, 100.64.0.x); docs/SCRUB.md says why.');
  }
  if (shown.length) {
    console.error(`check-personal: ${shown.length} string(s) the app shows or tells an agent name the first owner's own setup:`);
    for (const p of shown) console.error(`  ${p.file}:${p.line}: ${p.what}`);
    console.error('Use neutral words, or, where it is his own feature, name the place in KEPT (scripts/runtime-names.mjs) with why.');
  }
  if (problems.length || shown.length) process.exit(1);
  console.log(`check-personal: ${read} files read, none names a person's PC, account or network, and no string the app shows names the first owner's setup.`);
}
