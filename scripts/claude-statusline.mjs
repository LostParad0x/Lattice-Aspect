#!/usr/bin/env node
// Claude Code status-line sink for Agentic OS (wave 5, P4, 2026-11-05).
//
//   statusLine command:  node C:/Dev/Agentic-OS/scripts/claude-statusline.mjs C:/Dev/Agentic-OS/data/usage/claude-statusline.json
//
// Claude Code runs its status-line command after each update and pipes a JSON description of the session to it on stdin
// (https://code.claude.com/docs/en/statusline). For claude.ai Pro, Max and Ultra sign-ins that JSON carries
// `rate_limits.five_hour` and `rate_limits.seven_day` ({ used_percentage 0-100, resets_at Unix seconds }), once the
// session's first API response has arrived; a window can be absent, and Claude Code drops one once its reset passes.
//
// This script keeps only those documented rate-limit fields and the model's id and display name, and writes them to the
// file named by its one argument (atomically: a temporary file beside it, then a rename), for Agentic OS to read as
// "Claude Code status line". Nothing else from the input is kept: no transcript path, folder, session id, cost or text.
// With no rate_limits in the input the file is left as it was. It prints one short line for Claude Code to show, and
// never fails the status line: any problem prints the line it can and exits 0.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(process.argv[2] || path.join(HERE, '..', 'data', 'usage', 'claude-statusline.json'));
/** Claude Code's input is a few kilobytes; anything far larger is not read. */
const MAX_INPUT = 1024 * 1024;
/** Claude Code cancels a script still running at its next update; this is the script's own end, whatever happens. */
const DEADLINE_MS = 3000;
/** An unchanged reading is written again only after this long, so a burst of updates is one write. */
const REWRITE_MS = 60_000;
const WINDOWS = ['five_hour', 'seven_day', 'spend_limit'];

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const short = (v, n) => (typeof v === 'string' && v.length <= n && ![...v].some((c) => c.charCodeAt(0) < 32) ? v : undefined);

/** The documented windows, each { used_percentage, resets_at } as numbers; undefined when there are none. */
function pickRateLimits(input) {
  const rl = input && typeof input === 'object' ? input.rate_limits : undefined;
  if (!rl || typeof rl !== 'object') return undefined;
  const out = {};
  for (const name of WINDOWS) {
    const w = rl[name];
    if (!w || typeof w !== 'object' || !finite(w.used_percentage) || w.used_percentage < 0) continue;
    out[name] = { used_percentage: w.used_percentage, ...(finite(w.resets_at) && w.resets_at > 0 ? { resets_at: w.resets_at } : {}) };
  }
  return Object.keys(out).length ? out : undefined;
}

function pickModel(input) {
  const m = input && typeof input === 'object' ? input.model : undefined;
  const id = short(m?.id, 120), display = short(m?.display_name, 80);
  return id || display ? { ...(id ? { id } : {}), ...(display ? { display_name: display } : {}) } : undefined;
}

function line(model, rl) {
  const pct = (w) => `${Math.round(w.used_percentage)}%`;
  return [model?.display_name ?? model?.id ?? 'Claude', rl?.five_hour ? `5h ${pct(rl.five_hour)}` : undefined, rl?.seven_day ? `week ${pct(rl.seven_day)}` : undefined].filter(Boolean).join(' · ');
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function write(model, rl, now) {
  try {
    const had = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    if (same(had.rate_limits, rl) && same(had.model, model) && now - Date.parse(had.writtenAt) < REWRITE_MS) return;
  } catch {
    // no file yet, or one this script did not write whole
  }
  const record = { version: 1, writtenAt: new Date(now).toISOString(), ...(model ? { model } : {}), rate_limits: rl };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const tmp = `${OUT}.${process.pid}.${now}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`);
    fs.renameSync(tmp, OUT);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // already renamed
    }
  }
}

function finish(text) {
  process.stdout.write(`${text}\n`);
  process.exit(0);
}

const deadline = setTimeout(() => finish('Claude'), DEADLINE_MS);
deadline.unref();
const chunks = [];
let size = 0;
process.stdin.on('data', (c) => {
  size += c.length;
  if (size > MAX_INPUT) finish('Claude');
  else chunks.push(c);
});
process.stdin.on('error', () => finish('Claude'));
process.stdin.on('end', () => {
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    finish('Claude');
    return;
  }
  const model = pickModel(input), rl = pickRateLimits(input);
  if (rl) {
    try {
      write(model, rl, Date.now());
    } catch {
      // the status line still shows; Agentic OS keeps its older reading
    }
  }
  finish(line(model, rl));
});
