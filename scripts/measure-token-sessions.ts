/**
 * Measures token activity's reading of Claude Code's and Codex's session files (server/platform/usage-sessions.ts) on this
 * PC's real stores, read-only, into a throwaway data folder (never the app's own): the first full reading of the last 90
 * days pass after pass with the app's budget, then one steady-state pass a minute later (the app's steady pace). Prints
 * figures only: pass counts, bytes, times, the longest the event loop was held, the size of the state it keeps, and the
 * sums it counted. No path, name or text from the stores.
 *
 *   node scripts/job.mjs run --class exclusive --label "<who>" --minutes 15 -- npx tsx scripts/measure-token-sessions.ts <empty folder>
 */
import fs from 'node:fs';
import path from 'node:path';
import { defaultAgentDirs } from '../server/agents/transcripts.js';
import { PASS_BYTES, PASS_TIMES, SessionTokens, tokenSessionsFile } from '../server/platform/usage-sessions.js';

const dataDir = process.argv[2];
if (!dataDir || (fs.existsSync(dataDir) && fs.readdirSync(dataDir).length)) throw new Error('Name an empty folder for the throwaway state.');
const MAX_PASSES = 400, DEADLINE = Date.now() + 12 * 60_000;
const dirs = defaultAgentDirs();
const tokens = new SessionTokens({ dataDir, dirs: () => dirs });

// the longest the event loop was held while passes ran: a 10 ms timer's lateness
let worst = 0, last = performance.now();
const lag = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 10); last = now; }, 10);

const t0 = performance.now();
let passes = 0, bytes = 0, work = 0, slowest = 0, first = { pendingFiles: 0, pendingBytes: 0 };
for (;;) {
  const r = await tokens.pass();
  if (!passes) first = { pendingFiles: r.pendingFiles + r.files, pendingBytes: r.pendingBytes + r.bytes };
  passes++; bytes += r.bytes; work += r.ms; slowest = Math.max(slowest, r.ms);
  if (!r.pendingBytes || passes >= MAX_PASSES || Date.now() > DEADLINE) break;
}
const backfill = { passes, bytes, workMs: Math.round(work), wallMs: Math.round(performance.now() - t0), slowestPassMs: slowest, worstLoopHoldMs: Math.round(worst), filesAtStart: first.pendingFiles, bytesAtStart: first.pendingBytes, atAppPaceMinutes: Math.round(((passes - 1) * PASS_TIMES.readingMs + PASS_TIMES.firstMs + work) / 6000) / 10 };
// a steady-state pass at the app's pace: a minute later, when the sessions at work have written more
await new Promise((r) => setTimeout(r, PASS_TIMES.steadyMs));
worst = 0; last = performance.now();
const steady = await tokens.pass();
clearInterval(lag);
const today = new Date();
const from = new Date(today.getTime() - 89 * 86_400_000);
const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const sums: Record<string, { days: number; turns: number; responses: number; total: number }> = {};
for (const [, runtimes] of tokens.days(day(from), day(today))) for (const [r, b] of Object.entries(runtimes)) { const s = (sums[r] ??= { days: 0, turns: 0, responses: 0, total: 0 }); s.days++; s.turns += b!.turns; s.responses += b!.counted; s.total += b!.total ?? 0; }
console.log(JSON.stringify({ passBytes: PASS_BYTES, backfill, steady: { files: steady.files, bytes: steady.bytes, ms: steady.ms, worstLoopHoldMs: Math.round(worst), pendingBytes: steady.pendingBytes }, stateFileBytes: fs.statSync(tokenSessionsFile(dataDir)).size, counted: sums, names: Object.fromEntries(Object.entries(tokens.names()).map(([r, n]) => [r, n!.keys.length])), sources: { claude: tokens.source('claude'), codex: tokens.source('codex') } }, null, 1));
await tokens.stop();
fs.rmSync(path.join(dataDir, 'usage'), { recursive: true, force: true });
