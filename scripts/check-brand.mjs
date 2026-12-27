#!/usr/bin/env node
// The product is Lattice Aspect since 2026-11-21 (shared/brand.ts, docs/BRAND.md). This fails when the earlier name,
// "Agentic OS", is in something a person or an agent reads: a string, template text, JSX text or a pattern in the app's
// code. Part of `npm run lint`.
//
//   node scripts/check-brand.mjs          fail and list each place
//   node scripts/check-brand.mjs --list   list what is kept on purpose as well
//
// It reads code only, never comments, tests or documents: a comment may say what the app was called, a test may hold a
// project that is named Agentic OS, and records keep the name they were written with. What a program reads keeps the
// earlier name on purpose, and KEPT below is the whole list of where: paths and files on disk, text read back out of
// saved conversations, names other programs know the app by. A new entry there needs the same kind of reason.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OLD = 'Agentic OS', LIST = process.argv.includes('--list');

/**
 * Where the earlier name stays. A key is a file, or a folder ending in "/"; its value is `true` (the whole of it) or the
 * pieces of a line that mark the occurrences that stay. Each entry says why in a word or two.
 */
const KEPT = {
  // the names themselves, and the desktop shell's stable identity (the profile folder, a copy's profile folder)
  'shared/brand.ts': true,
  'desktop/identity.ts': true,
  'scripts/check-brand.mjs': true,
  // paths on disk that installs and data already use
  'scripts/release.mjs': ["'Programs', 'Agentic OS'", "'Agentic OS.exe'"],
  'scripts/install-channel.mjs': ["'Agentic OS'", "'Agentic OS MCP'"],
  'scripts/service-proof.mjs': ["path.join(localRoot, 'Agentic OS')"],
  'server/lib/user-paths.ts': ["path.join(localAppData(env, home), 'Agentic OS')"],
  'server/platform/mcp-readiness.ts': ["'Agentic OS MCP'", 'START_LINE ='],
  'server/starters/routes.ts': ["'Documents', 'Agentic OS'"],
  // this repository's own project in the workspace, and its note in the owner's vault: a project's name, not the product's
  'server/seed.ts': true,
  // text the app writes into agents' conversations and reads back out of saved ones: both names are read, the new one written
  'shared/rooms.ts': ['FORMER_PEER_REQUEST =', 'DELIVERY_NAMES ='],
  'server/agents/managed/local-context.ts': ['OWN_NOTE =', 'FORMER_REMOVED_START ='],
  'server/notifications/center.ts': ['(?:Lattice Aspect|Agentic OS) restarted'],
  // the Claude relay, handoffs and summaries: the session names and fixed lines Claude Code and Codex record with a message,
  // which the app recognises its own messages by. Unchanged until they can be changed with a real round trip watched.
  'server/agents/relay-note.ts': true,
  'server/agents/runner.ts': ['CLAUDE_RELAY_SUMMARY ='],
  'server/projects/summary.ts': ['SUMMARY_NAME ='],
  'shared/orchestration.ts': ['Handoff via Agentic OS:'],
  // the git identity the app commits integrations under, which a repository's history already holds
  'server/orchestration/worktrees.ts': ["GIT_AUTHOR_NAME: 'Agentic OS'"],
  // the MCP gateway's start line, which the app finds in its log by these words (server/platform/mcp-readiness.ts START_LINE);
  // its instructions and tool descriptions say Lattice Aspect since 2026-11-26 (the owner: "Yes, make them generic")
  'server/mcp-gateway/index.ts': ['read-only MCP listening at'],
  // a copy built for someone else: its installer, folder and file names stay until its next release is planned
  'share/': true,
  'scripts/share.mjs': true,
  'scripts/share-release.mjs': true,
  // vendored code and its patches
  'vendor/': true,
};

const K = ts.SyntaxKind, TEXT = new Set([K.StringLiteral, K.NoSubstitutionTemplateLiteral, K.TemplateHead, K.TemplateMiddle, K.TemplateTail, K.JsxText, K.RegularExpressionLiteral]);
const isTest = (f) => /(^|\/)__tests__\//.test(f) || /\.test\.[cm]?[jt]sx?$/.test(f) || /(^|\/)(perf|qa)\//.test(f);
// the app's own code, read from the folders that hold it (no git needed: an exported copy has none)
const CODE = /\.(ts|tsx|cts|mts|mjs|js|cjs)$/, SKIP = new Set(['node_modules', 'dist', 'app-dist', 'app-stage', 'app-stage-v2', 'release', 'data', '.git']);
const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (SKIP.has(e.name) ? [] : e.isDirectory() ? walk(`${dir}/${e.name}`) : CODE.test(e.name) ? [`${dir}/${e.name}`] : []));
const tracked = ['client', 'server', 'shared', 'desktop', 'scripts', 'share'].filter((d) => fs.existsSync(path.join(ROOT, d))).flatMap(walk).filter((f) => fs.readFileSync(path.join(ROOT, f), 'utf8').includes(OLD));

const found = [], kept = [];
for (const f of tracked) {
  if (isTest(f)) continue;
  const raw = fs.readFileSync(path.join(ROOT, f), 'utf8');
  const sf = ts.createSourceFile(f, raw, ts.ScriptTarget.Latest, true, /\.tsx$/.test(f) ? ts.ScriptKind.TSX : undefined);
  const dir = Object.keys(KEPT).find((k) => k.endsWith('/') && f.startsWith(k)), rule = dir ? KEPT[dir] : KEPT[f], lines = raw.split('\n');
  const visit = (n) => {
    if (TEXT.has(n.kind)) {
      const start = n.getStart(sf), text = raw.slice(start, n.end);
      for (let i = text.indexOf(OLD); i >= 0; i = text.indexOf(OLD, i + 1)) {
        const line = sf.getLineAndCharacterOfPosition(start + i).line, words = lines[line].trim().slice(0, 160);
        const stays = rule === true || (Array.isArray(rule) && rule.some((piece) => lines[line].includes(piece)));
        (stays ? kept : found).push(`${f}:${line + 1}: ${words}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

if (LIST) console.log(`Kept on purpose (${kept.length}):\n${kept.map((k) => `  ${k}`).join('\n')}\n`);
if (found.length) {
  console.error(`The earlier name, "${OLD}", is in ${found.length} place${found.length === 1 ? '' : 's'} a person or an agent reads. The product is Lattice Aspect (shared/brand.ts):\n${found.map((k) => `  ${k}`).join('\n')}\nUse the new name, or, where a program reads the text, name the place in KEPT (scripts/check-brand.mjs) with why.`);
  process.exit(1);
}
console.log(`The earlier name is in no string the app shows (${kept.length} kept on purpose: paths, saved-conversation markers, names other programs use).`);
