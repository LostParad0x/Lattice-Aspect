import fs from 'node:fs';
import path from 'node:path';
import type { AgentEvent, AgentProvider, AgentSummary } from '../../shared/types.js';
import { foldPlan, isPlanTool, isTaskTool, planSteps, taskBoard, taskCall, taskResult, type AgentPlan, type PlanStep, type TaskBoard } from '../../shared/plan.js';
import { homeDir } from '../providers/common.js';
import { LoopSlice } from '../lib/loop-yield.js';
import { climbsOut } from '../lib/paths.js';
import { redactSecrets } from './redact.js';
import { handoffText, relayedText } from './relay-note.js';
import { defaultAntigravityDirs, findAntigravityTranscript, parseAntigravityRecord } from './antigravity-index.js';
import { defaultGrokSessionsDir, findGrokTranscript, parseGrokRecord } from './grok-index.js';

/**
 * Reads Claude Code and Codex session transcripts from their own stores and turns them into a common event list.
 * Formats inspected on this machine on 2026-10-02 (Claude Code 2.1.285, codex-cli 0.159.1):
 *  - Claude: ~/.claude/projects/<encoded cwd>/<session uuid>.jsonl; records `user`, `assistant`, `system`, plus
 *    housekeeping (`custom-title`, `cost-state`, `attachment`, ...). Assistant content blocks: text, tool_use, thinking.
 *  - Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl; `session_meta`, `response_item` (message,
 *    reasoning, function_call, custom_tool_call and their outputs), `event_msg` (task_started, task_complete, ...).
 * Reading is strictly read-only and bounded; every text field passes through redactSecrets.
 */

export interface AgentDirs {
  claudeProjects: string;
  codexSessions: string;
  /** The Claude desktop app's conversation index (app-index.ts), in one or more folders. Absent means no app conversations are known. */
  claudeApp?: string | string[];
  /** Claude Code's registry of live sessions (claude-registry.ts). Absent means none can be messaged in place. */
  claudeSessions?: string;
  /** Antigravity app and CLI data folders (antigravity-index.ts). Absent means none are read. */
  antigravity?: string | string[];
  /** Grok CLI's sessions folder (grok-index.ts). Absent means none are read. */
  grokSessions?: string;
}

export function defaultAgentDirs(): AgentDirs {
  const codexHome = process.env.CODEX_HOME || path.join(homeDir(), '.codex');
  const dirs: AgentDirs = {
    claudeProjects: process.env.AGENTIC_OS_CLAUDE_PROJECTS || path.join(homeDir(), '.claude', 'projects'),
    codexSessions: process.env.AGENTIC_OS_CODEX_SESSIONS || path.join(codexHome, 'sessions'),
    claudeApp: process.env.AGENTIC_OS_CLAUDE_APP_SESSIONS || defaultClaudeAppDirs(),
    claudeSessions: process.env.AGENTIC_OS_CLAUDE_SESSIONS || path.join(homeDir(), '.claude', 'sessions'),
    antigravity: process.env.AGENTIC_OS_ANTIGRAVITY_DIRS ? process.env.AGENTIC_OS_ANTIGRAVITY_DIRS.split(path.delimiter).filter(Boolean) : defaultAntigravityDirs(homeDir()),
    grokSessions: process.env.AGENTIC_OS_GROK_SESSIONS || defaultGrokSessionsDir(homeDir()),
  };
  const problem = claudeAppIndexProblem(dirs);
  if (problem && !warnedNoAppIndex) { warnedNoAppIndex = true; console.warn(`[agentic-os] ${problem}`); }
  return dirs;
}
let warnedNoAppIndex = false;

/**
 * Why the Claude desktop app's conversations cannot be told apart, or undefined (2026-11-03): no folder of its index
 * exists. Without it a desktop conversation reads as a plain Claude Code session, and Continue and a non-fork resume
 * would be offered on a conversation the app owns. Logged once at startup; the health check can show it.
 */
export function claudeAppIndexProblem(dirs: Pick<AgentDirs, 'claudeApp'>, platform: string = process.platform): string | undefined {
  if (platform !== 'win32' && platform !== 'darwin') return undefined;
  const roots = dirs.claudeApp === undefined ? [] : Array.isArray(dirs.claudeApp) ? dirs.claudeApp : [dirs.claudeApp];
  if (roots.some((r) => isDir(r))) return undefined;
  return `The Claude desktop app's conversation index was not found (${roots.length ? roots.join('; ') : 'no folder to look in'}). Its conversations will read as plain Claude Code sessions until it is.`;
}

/** The Claude desktop app's MSIX package on Windows (inspected on this machine on 2026-10-02). */
export const CLAUDE_APP_PACKAGE = 'Claude_pzs8sxrjxfjjc';

/** Where the Windows app keeps its data since late 2026 (found on 2026-11-03): %LOCALAPPDATA%\Claude-Data\claude_<id>. */
const CLAUDE_DATA = 'Claude-Data';
const CLAUDE_DATA_CHILD = /^claude_[a-z0-9]{1,64}$/i;

/** Each %LOCALAPPDATA%\Claude-Data\claude_<id> folder, found rather than named, so a new package id is still found. */
export function claudeDataRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!env.LOCALAPPDATA) return [];
  const base = path.join(env.LOCALAPPDATA, CLAUDE_DATA);
  return safeReaddir(base).filter((n) => CLAUDE_DATA_CHILD.test(n) && isDir(path.join(base, n))).sort().map((n) => path.join(base, n));
}

/**
 * Where the Claude desktop app keeps its conversation index. The current Windows app keeps it in
 * %LOCALAPPDATA%\Claude-Data\claude_<id>\claude-code-sessions (2026-11-03), looked for first. Before that the app was an
 * MSIX package that wrote under %APPDATA% in the package's own folder, seen at %APPDATA% only inside the package, so
 * Agentic OS reads the package folder, then %APPDATA% for an install that is not packaged. All are kept; duplicates map
 * the same way.
 */
export function defaultClaudeAppDirs(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  if (platform === 'win32') {
    const dirs = [
      ...claudeDataRoots(env).map((root) => path.join(root, 'claude-code-sessions')).filter((d) => isDir(d)),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Packages', CLAUDE_APP_PACKAGE, 'LocalCache', 'Roaming', 'Claude', 'claude-code-sessions'),
      env.APPDATA && path.join(env.APPDATA, 'Claude', 'claude-code-sessions'),
    ].filter((d): d is string => !!d);
    return dirs.length ? dirs : undefined;
  }
  if (platform === 'darwin') return [path.join(homeDir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions')];
  return undefined;
}

/**
 * True for a folder the Windows Claude app keeps in its own storage (anything under %APPDATA%\Claude, or since
 * 2026-11-03 under %LOCALAPPDATA%\Claude-Data\claude_<id>, such as the scratch folders of conversations started without
 * a project). The app's own processes are the ones that use those.
 */
export function inClaudeAppStorage(dir: string | undefined, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!dir || platform !== 'win32') return false;
  const inside = (root: string) => { const rel = path.win32.relative(root, dir); return !!rel && !climbsOut(rel, true) && !path.win32.isAbsolute(rel); };
  if (env.APPDATA && inside(path.win32.join(env.APPDATA, 'Claude'))) return true;
  if (!env.LOCALAPPDATA) return false;
  const rel = path.win32.relative(path.win32.join(env.LOCALAPPDATA, CLAUDE_DATA), dir);
  if (!rel || climbsOut(rel, true) || path.win32.isAbsolute(rel)) return false;
  const [child, ...rest] = rel.split(/[\\/]/);
  return CLAUDE_DATA_CHILD.test(child ?? '') && rest.some((x) => !!x);
}

/** Claude and Codex both use UUID-style ids. */
export const SESSION_ID_RE = /^[0-9a-f][0-9a-f-]{7,63}$/i;
const CODEX_FILE_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export interface TranscriptFile {
  provider: AgentProvider;
  sessionId: string;
  file: string;
  mtimeMs: number;
  size: number;
}

// ------------------------------------------------------------------ discovery

/** Every top-level Claude session file (sub-agent transcripts live in nested folders and are skipped). */
export function listClaudeFiles(dirs: AgentDirs): TranscriptFile[] {
  const root = dirs.claudeProjects;
  if (!fs.existsSync(root)) return [];
  const out: TranscriptFile[] = [];
  for (const dir of safeReaddir(root)) {
    const abs = path.join(root, dir);
    if (!isDir(abs)) continue;
    for (const f of safeReaddir(abs)) {
      if (!f.endsWith('.jsonl')) continue;
      const id = f.slice(0, -'.jsonl'.length);
      if (!SESSION_ID_RE.test(id)) continue;
      const st = safeStat(path.join(abs, f));
      if (st) out.push({ provider: 'claude', sessionId: id, file: path.join(abs, f), mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Whether Claude Code looks never set up on this PC (2026-11-26): its binary is the default `claude` (no path named in
 * data/config.json or AGENTIC_OS_CLAUDE_BIN) and its session store holds no session. Only then is a binary that cannot
 * be found nothing to warn about; one that was named, or that left sessions, has gone missing and is a fault.
 */
export function claudeNeverSetUp(claudeBinary: string, dirs: Pick<AgentDirs, 'claudeProjects'>): boolean {
  if (claudeBinary.trim().toLowerCase() !== 'claude') return false;
  const root = dirs.claudeProjects;
  for (const dir of safeReaddir(root)) {
    const abs = path.join(root, dir);
    if (isDir(abs) && safeReaddir(abs).some((f) => f.endsWith('.jsonl'))) return false;
  }
  return true;
}

/** Newest Codex rollouts first; walks year/month/day folders newest first and stops once `limit` files are found. */
export function listCodexFiles(dirs: AgentDirs, limit = 150): TranscriptFile[] {
  const root = dirs.codexSessions;
  if (!fs.existsSync(root)) return [];
  const out: TranscriptFile[] = [];
  const desc = (xs: string[], re: RegExp) => xs.filter((x) => re.test(x)).sort().reverse();
  outer: for (const y of desc(safeReaddir(root), /^\d{4}$/)) {
    for (const m of desc(safeReaddir(path.join(root, y)), /^\d{2}$/)) {
      for (const d of desc(safeReaddir(path.join(root, y, m)), /^\d{2}$/)) {
        const dir = path.join(root, y, m, d);
        for (const f of safeReaddir(dir)) {
          const id = CODEX_FILE_ID.exec(f)?.[1];
          if (!id) continue;
          const st = safeStat(path.join(dir, f));
          if (st) out.push({ provider: 'codex', sessionId: id.toLowerCase(), file: path.join(dir, f), mtimeMs: st.mtimeMs, size: st.size });
        }
        if (out.length >= limit) break outer;
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** listClaudeFiles without blocking the event loop: the same files in the same order, read with fs.promises. */
export async function listClaudeFilesAsync(dirs: AgentDirs): Promise<TranscriptFile[]> {
  const root = dirs.claudeProjects;
  if (!(await safeStatAsync(root))) return [];
  const out: TranscriptFile[] = [];
  for (const dir of await safeReaddirAsync(root)) {
    const abs = path.join(root, dir);
    if (!(await safeStatAsync(abs))?.isDirectory()) continue;
    const names = (await safeReaddirAsync(abs)).filter((f) => f.endsWith('.jsonl') && SESSION_ID_RE.test(f.slice(0, -'.jsonl'.length)));
    const stats = await Promise.all(names.map((f) => safeStatAsync(path.join(abs, f))));
    names.forEach((f, i) => {
      const st = stats[i];
      if (st) out.push({ provider: 'claude', sessionId: f.slice(0, -'.jsonl'.length), file: path.join(abs, f), mtimeMs: st.mtimeMs, size: st.size });
    });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** listCodexFiles without blocking the event loop: the same walk, newest days first, stopping once `limit` files are found. */
export async function listCodexFilesAsync(dirs: AgentDirs, limit = 150): Promise<TranscriptFile[]> {
  const root = dirs.codexSessions;
  if (!(await safeStatAsync(root))) return [];
  const out: TranscriptFile[] = [];
  const desc = (xs: string[], re: RegExp) => xs.filter((x) => re.test(x)).sort().reverse();
  outer: for (const y of desc(await safeReaddirAsync(root), /^\d{4}$/)) {
    for (const m of desc(await safeReaddirAsync(path.join(root, y)), /^\d{2}$/)) {
      for (const d of desc(await safeReaddirAsync(path.join(root, y, m)), /^\d{2}$/)) {
        const dir = path.join(root, y, m, d);
        const found = (await safeReaddirAsync(dir)).map((f) => ({ f, id: CODEX_FILE_ID.exec(f)?.[1] })).filter((x): x is { f: string; id: string } => !!x.id);
        const stats = await Promise.all(found.map((x) => safeStatAsync(path.join(dir, x.f))));
        found.forEach((x, i) => {
          const st = stats[i];
          if (st) out.push({ provider: 'codex', sessionId: x.id.toLowerCase(), file: path.join(dir, x.f), mtimeMs: st.mtimeMs, size: st.size });
        });
        if (out.length >= limit) break outer;
      }
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

const located = new Map<string, string>();

/** Find a session's transcript by id, searching only the provider's own store. */
export function findTranscript(dirs: AgentDirs, provider: AgentProvider, sessionId: string): string | undefined {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const storeKey = provider === 'claude' ? dirs.claudeProjects : provider === 'antigravity' ? `${([] as string[]).concat(dirs.antigravity ?? []).join('|')}|${dirs.codexSessions}` : provider === 'grok' ? `${dirs.grokSessions ?? ''}|${dirs.codexSessions}` : dirs.codexSessions;
  const cacheKey = `${provider}:${sessionId.toLowerCase()}:${storeKey}`;
  const hit = located.get(cacheKey);
  if (hit && fs.existsSync(hit)) return hit;
  let found: string | undefined;
  if (provider === 'claude') {
    for (const dir of safeReaddir(dirs.claudeProjects)) {
      const candidate = path.join(dirs.claudeProjects, dir, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) {
        found = candidate;
        break;
      }
    }
  } else if (provider === 'antigravity') {
    found = findAntigravityTranscript(dirs.antigravity, sessionId) ?? listCodexFiles(dirs, 100000).find((f) => f.sessionId === sessionId.toLowerCase())?.file;
  } else if (provider === 'grok') {
    found = findGrokTranscript(dirs.grokSessions, sessionId) ?? listCodexFiles(dirs, 100000).find((f) => f.sessionId === sessionId.toLowerCase())?.file;
  } else {
    found = listCodexFiles(dirs, 100000).find((f) => f.sessionId === sessionId.toLowerCase())?.file;
  }
  if (found) located.set(cacheKey, found);
  return found;
}

// ------------------------------------------------------------------ reading

export interface Line {
  offset: number;
  text: string;
}

/**
 * Read complete lines from [start, end). `start` must be a line boundary (or 0); a trailing partial line is left
 * for the next read. Returns the offset just after the last complete line.
 */
export function readLines(file: string, start: number, end: number): { lines: Line[]; start: number; end: number } {
  const len = Math.max(0, end - start);
  if (!len) return { lines: [], start, end: start };
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  let n = 0;
  try {
    n = fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  return splitLines(buf, n, start);
}

/** readLines without blocking the event loop (fs.promises); the same lines. */
export async function readLinesAsync(file: string, start: number, end: number): Promise<{ lines: Line[]; start: number; end: number }> {
  const len = Math.max(0, end - start);
  if (!len) return { lines: [], start, end: start };
  const { buf, n } = await readBytesAsync(file, start, len);
  return splitLines(buf, n, start);
}

async function readBytesAsync(file: string, start: number, len: number): Promise<{ buf: Buffer; n: number }> {
  const buf = Buffer.alloc(len);
  const fh = await fs.promises.open(file, 'r');
  try {
    const { bytesRead } = await fh.read(buf, 0, len, start);
    return { buf, n: bytesRead };
  } finally {
    await fh.close();
  }
}

/** The complete lines in the first `n` bytes of `buf`, which was read from `start`. */
function splitLines(buf: Buffer, n: number, start: number): { lines: Line[]; start: number; end: number } {
  const lines: Line[] = [];
  let lineStart = 0;
  let lastEnd = 0;
  for (let i = 0; i < n; i++) {
    if (buf[i] !== 0x0a) continue;
    let j = i;
    if (j > lineStart && buf[j - 1] === 0x0d) j--;
    if (j > lineStart) lines.push({ offset: start + lineStart, text: buf.subarray(lineStart, j).toString('utf8') });
    lineStart = i + 1;
    lastEnd = i + 1;
  }
  return { lines, start, end: start + lastEnd };
}

/** The first newline at or after `from` and before `to`, read in chunks; -1 when there is none. */
export function lineEndAfter(file: string, from: number, to: number): number {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (let at = from; at < to; at += buf.length) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, to - at), at);
      if (n <= 0) break;
      const i = buf.subarray(0, n).indexOf(0x0a);
      if (i >= 0) return at + i;
    }
  } finally {
    fs.closeSync(fd);
  }
  return -1;
}

/**
 * The window of complete lines around the record that starts at `offset` (where an activity event was recorded), so a
 * conversation can open at that event: up to `before` bytes ahead of it, the record itself, and up to `after` bytes after.
 */
export function readWindowAround(file: string, offset: number, size: number, before = 350_000, after = 350_000): { lines: Line[]; start: number; end: number } {
  const at = Math.max(0, Math.min(offset, size));
  const nl = lineEndAfter(file, at, Math.min(size, at + 8 * 1024 * 1024));
  const end = Math.min(size, Math.max(nl >= 0 ? nl + 1 : at, at + after));
  return readWindowBefore(file, end, end - Math.max(0, at - before));
}

/** The window of complete lines that ends at `end` (a line boundary) and starts at most `maxBytes` earlier. */
export function readWindowBefore(file: string, end: number, maxBytes: number): { lines: Line[]; start: number; end: number } {
  const from = Math.max(0, end - maxBytes);
  if (from === 0) return readLines(file, 0, end);
  // Read one byte early: a newline there means the window starts exactly on a line. A line cut by the window start
  // is dropped and left for the next window back, however long it is (a screenshot result can run to megabytes).
  const r = readLines(file, from - 1, end);
  const lines = r.lines.filter((l) => l.offset >= from);
  return { lines, start: lines[0]?.offset ?? from, end: r.end };
}

/** readWindowBefore without blocking the event loop (fs.promises); the same window. */
export async function readWindowBeforeAsync(file: string, end: number, maxBytes: number): Promise<{ lines: Line[]; start: number; end: number }> {
  const from = Math.max(0, end - maxBytes);
  if (from === 0) return readLinesAsync(file, 0, end);
  const r = await readLinesAsync(file, from - 1, end);
  const lines = r.lines.filter((l) => l.offset >= from);
  return { lines, start: lines[0]?.offset ?? from, end: r.end };
}

/**
 * Only the lines of readWindowBefore's window that contain one of `needles` (ASCII), found by searching the bytes, so
 * a deep look back through megabytes decodes just the few records it needs. The result is exactly
 * `readWindowBefore(...).lines.filter((l) => needles.some((x) => l.text.includes(x)))`: an ASCII byte never occurs
 * inside a multi-byte UTF-8 character, so a byte match is a text match.
 */
function matchingLines(buf: Buffer, n: number, start: number, from: number, needles: string[]): Line[] {
  const view = buf.subarray(0, n);
  const seen = new Set<number>();
  const out: Line[] = [];
  for (const needle of needles) {
    const nb = Buffer.from(needle, 'latin1');
    for (let at = view.indexOf(nb); at >= 0; ) {
      const ls = at === 0 ? 0 : view.lastIndexOf(0x0a, at - 1) + 1;
      const le = view.indexOf(0x0a, at + nb.length);
      if (le < 0) break; // a trailing partial line is left for the next read, as readLines leaves it
      // the window drops the line cut by its start (readWindowBefore reads one byte early to see it)
      if (!seen.has(ls) && start + ls >= from) {
        seen.add(ls);
        out.push({ offset: start + ls, text: view.subarray(ls, le > ls && view[le - 1] === 0x0d ? le - 1 : le).toString('utf8') });
      }
      at = view.indexOf(nb, le + 1);
    }
  }
  return out.sort((a, b) => a.offset - b.offset);
}

function matchingRange(end: number, maxBytes: number): { from: number; start: number } {
  const from = Math.max(0, end - maxBytes);
  return { from, start: from === 0 ? 0 : from - 1 };
}

function readMatchingBefore(file: string, end: number, maxBytes: number, needles: string[]): Line[] {
  const { from, start } = matchingRange(end, maxBytes);
  const len = Math.max(0, end - start);
  if (!len) return [];
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  let n = 0;
  try {
    n = fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  return matchingLines(buf, n, start, from, needles);
}

async function readMatchingBeforeAsync(file: string, end: number, maxBytes: number, needles: string[]): Promise<Line[]> {
  const { from, start } = matchingRange(end, maxBytes);
  const len = Math.max(0, end - start);
  if (!len) return [];
  const { buf, n } = await readBytesAsync(file, start, len);
  return matchingLines(buf, n, start, from, needles);
}

// ------------------------------------------------------------------ parsing

export interface ParseMeta {
  title?: string;
  model?: string;
  effort?: string;
  costUsd?: number;
  cwd?: string;
  startedAt?: string;
  firstUserText?: string;
  entrypoint?: string;
  originator?: string;
  threadSource?: string;
  /** Codex: the last turn event seen was task_started. */
  turnOpen?: boolean;
  lastTurnEventAt?: string;
  /** Codex: the sandbox and approval policy the thread last ran with (its turn_context). */
  sandbox?: string;
  approval?: string;
  /** Claude: the permission mode of the newest prompt seen (bypassPermissions, default, acceptEdits, ...). */
  permissionMode?: string;
  /** Claude: the quota state Claude Code recorded on its newest rate-limit error (quotaLimits), with when. */
  quota?: { at?: string; status?: string; rateLimitType?: string; resetsAt?: number };
  /** Codex: an approval or input request the thread recorded and has not moved past yet. */
  approvalRequest?: { at?: string; type: string };
}

const TEXT_CAP = 12000;
const TOOL_CAP = 4000;
const SUMMARY_CAP = 700;

function cap(text: string, max = TEXT_CAP): { text: string; truncated?: boolean } {
  const clean = redactSecrets(text);
  return clean.length > max ? { text: clean.slice(0, max) + '…', truncated: true } : { text: clean };
}

function stripTags(s: string): string {
  return s.replace(/<\/?[a-z][a-z0-9_-]*(?:\s[^>]*)?>/gi, '');
}

function blocksText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    const t = (b as any).type;
    if ((t === 'text' || t === 'input_text' || t === 'output_text') && typeof (b as any).text === 'string') parts.push((b as any).text);
    else if (t === 'image' || t === 'input_image') parts.push('(image)');
  }
  return parts.join('\n');
}

/** A short, human summary of a tool call's input. */
export function summarizeToolInput(input: unknown): string {
  if (typeof input === 'string') {
    const s = input.trim();
    if (s.startsWith('{')) {
      try {
        return summarizeToolInput(JSON.parse(s));
      } catch {
        return s;
      }
    }
    return s;
  }
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  if (typeof o.pattern === 'string' && o.pattern.trim()) {
    const where = typeof o.path === 'string' ? o.path : typeof o.glob === 'string' ? o.glob : '';
    return where ? `${o.pattern}  in ${where}` : o.pattern;
  }
  for (const k of ['command', 'cmd', 'file_path', 'path', 'notebook_path', 'url', 'query', 'code', 'description', 'prompt', 'skill', 'input']) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(' ');
  }
  return JSON.stringify(o);
}

const CLAUDE_INJECTED = /^<(system-reminder|task-notification|ide_|user-prompt-submit-hook)/;

function claudeRecord(rec: any, offset: number, meta: ParseMeta): AgentEvent[] {
  const at = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
  const side = rec.isSidechain === true ? true : undefined;
  const ev = (i: number, e: Omit<AgentEvent, 'id' | 'at'>): AgentEvent => ({ id: `${offset}:${i}`, at, ...(side ? { sidechain: true } : {}), ...e });
  const userText = (raw: string, i: number): AgentEvent[] => {
    const s = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    if (!s || CLAUDE_INJECTED.test(s)) return [];
    if (s.startsWith('[Request interrupted')) return [ev(i, { role: 'system', kind: 'status', text: 'Interrupted by the user' })];
    if (s.startsWith('<command-name>') || s.startsWith('<command-message>')) {
      const name = /<command-name>([^<]*)<\/command-name>/.exec(s)?.[1]?.trim();
      const args = /<command-args>([^<]*)<\/command-args>/.exec(s)?.[1]?.trim();
      return [ev(i, { role: 'user', kind: 'status', text: `Ran ${name || 'a command'}${args ? ` ${args}` : ''}` })];
    }
    if (s.startsWith('<local-command-')) {
      const t = stripTags(s).trim();
      return t ? [ev(i, { role: 'system', kind: 'status', ...cap(t, 600) })] : [];
    }
    const handed = handoffText(s);
    if (handed !== undefined) return [ev(i, { role: 'user', kind: 'text', ...cap(handed || '(empty handoff)'), handoff: true, from: 'Lattice Aspect' })];
    if (!side && meta.firstUserText === undefined) meta.firstUserText = s;
    return [ev(i, { role: 'user', kind: 'text', ...cap(s) })];
  };
  switch (rec.type) {
    case 'custom-title':
      if (typeof rec.customTitle === 'string' && rec.customTitle.trim()) meta.title = rec.customTitle.trim();
      return [];
    case 'agent-name':
      if (typeof rec.agentName === 'string' && rec.agentName.trim() && !meta.title) meta.title = rec.agentName.trim();
      return [];
    case 'cost-state':
      if (typeof rec.totalCostUSD === 'number') meta.costUsd = rec.totalCostUSD;
      return [];
    case 'system': {
      if (rec.subtype === 'compact_boundary') return [ev(0, { role: 'system', kind: 'status', text: 'Conversation compacted' })];
      if (rec.subtype === 'local_command' && typeof rec.content === 'string') {
        const t = stripTags(rec.content).trim();
        return t ? [ev(0, { role: 'system', kind: 'status', ...cap(t, 600) })] : [];
      }
      if (rec.level === 'error' && typeof rec.content === 'string') return [ev(0, { role: 'system', kind: 'error', isError: true, ...cap(rec.content, 2000) })];
      return [];
    }
    case 'user': {
      // the user can switch modes during a session, so each prompt overwrites the last: the newest wins
      if (typeof rec.permissionMode === 'string' && /^[A-Za-z]{1,40}$/.test(rec.permissionMode)) meta.permissionMode = rec.permissionMode;
      // Claude Code keeps a message another session sent (Agentic OS's relay included) as a meta record for the model,
      // with the plain message in origin.body. Show it: the user's own words for a relay, otherwise the sender's name.
      const peer = rec.isMeta && rec.origin?.kind === 'peer' && typeof rec.origin.body === 'string' ? rec.origin : undefined;
      if (peer) {
        const handed = handoffText(peer.body);
        if (handed !== undefined) return [ev(0, { role: 'user', kind: 'text', ...cap(handed || '(empty handoff)', TEXT_CAP), handoff: true, from: 'Lattice Aspect' })];
        const mine = relayedText(peer.body, typeof peer.name === 'string' ? peer.name.trim() : undefined);
        const text = (mine ?? peer.body).trim();
        const from = typeof peer.name === 'string' && peer.name.trim() ? peer.name.trim().slice(0, 80) : 'another session';
        return text ? [ev(0, { role: 'user', kind: 'text', ...cap(text, TEXT_CAP), ...(mine !== undefined ? { relayed: true } : { from }) })] : [];
      }
      if (rec.isMeta || rec.isCompactSummary || rec.isVisibleInTranscriptOnly) return [];
      if (typeof rec.cwd === 'string' && !meta.cwd) meta.cwd = rec.cwd;
      if (typeof rec.entrypoint === 'string' && !meta.entrypoint) meta.entrypoint = rec.entrypoint;
      if (at && !meta.startedAt) meta.startedAt = at;
      const c = rec.message?.content;
      if (typeof c === 'string') return userText(c, 0);
      if (!Array.isArray(c)) return [];
      const out: AgentEvent[] = [];
      c.forEach((b: any, i: number) => {
        if (b?.type === 'text' && typeof b.text === 'string') out.push(...userText(b.text, i));
        else if (b?.type === 'tool_result') out.push(ev(i, { role: 'tool', kind: 'tool_result', tool: { name: '', callId: b.tool_use_id }, ...(b.is_error === true ? { isError: true } : {}), ...cap(blocksText(b.content) || '(no output)', TOOL_CAP) }));
        else if (b?.type === 'image') out.push(ev(i, { role: 'user', kind: 'text', text: '(image)' }));
      });
      return out;
    }
    case 'assistant': {
      const m = rec.message ?? {};
      if (typeof m.model === 'string' && !m.model.startsWith('<')) meta.model = m.model;
      if (typeof rec.cwd === 'string' && !meta.cwd) meta.cwd = rec.cwd;
      if (typeof rec.entrypoint === 'string' && !meta.entrypoint) meta.entrypoint = rec.entrypoint;
      if (typeof rec.effort === 'string') meta.effort = rec.effort;
      if (rec.isApiErrorMessage) {
        const q = rec.quotaLimits && typeof rec.quotaLimits === 'object' ? rec.quotaLimits : undefined;
        if (q) meta.quota = { at, ...(typeof q.status === 'string' ? { status: q.status } : {}), ...(typeof q.rateLimitType === 'string' ? { rateLimitType: q.rateLimitType } : {}), ...(typeof q.resetsAt === 'number' ? { resetsAt: q.resetsAt } : {}) };
        const code = typeof rec.error === 'string' && /^[a-z_]{2,40}$/.test(rec.error) ? rec.error : typeof rec.apiErrorStatus === 'number' ? String(rec.apiErrorStatus) : undefined;
        return [ev(0, { role: 'assistant', kind: 'error', isError: true, ...(code ? { errorCode: code } : {}), ...cap(blocksText(m.content) || 'API error', 2000) })];
      }
      const c = m.content;
      if (typeof c === 'string') return c.trim() ? [ev(0, { role: 'assistant', kind: 'text', ...cap(c) })] : [];
      if (!Array.isArray(c)) return [];
      const out: AgentEvent[] = [];
      c.forEach((b: any, i: number) => {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.push(ev(i, { role: 'assistant', kind: 'text', ...cap(b.text) }));
        else if (b?.type === 'tool_use') {
          const summary = cap(summarizeToolInput(b.input), SUMMARY_CAP).text;
          const ask = b.name === NEXT_STEP_TOOL && b.input?.blocked === true && typeof b.input.ask === 'string' && b.input.ask.trim() ? cap(b.input.ask.trim(), 300).text : undefined;
          out.push(ev(i, { role: 'assistant', kind: 'tool_call', tool: { name: String(b.name ?? 'tool'), callId: typeof b.id === 'string' ? b.id : undefined, summary, ...(ask ? { ask } : {}) } }));
        } else if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) out.push(ev(i, { role: 'assistant', kind: 'thinking', ...cap(b.thinking, 4000) }));
      });
      return out;
    }
    default:
      return [];
  }
}

const CODEX_INJECTED = [/^<environment_context>/, /^# AGENTS\.md instructions/, /^<recommended_plugins>/, /^<send_user_message_question_/, /^<\/?image\b/, /^# Files (mentioned|pasted) by the user/, /^<external_codex_apps/, /^# Chrome tabs/, /^<user_instructions>/, /^<app-context>/, /^<permissions/, /^<INSTRUCTIONS>/i, /^<turn_aborted>/, /^<user_shell_command>/];

function codexUserText(content: unknown): string {
  if (typeof content === 'string') return CODEX_INJECTED.some((r) => r.test(content.trim())) ? '' : content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  let image = false;
  for (const c of content) {
    if (c?.type === 'input_image') image = true;
    if (c?.type !== 'input_text' || typeof c.text !== 'string') continue;
    const t = c.text.trim();
    if (t && !CODEX_INJECTED.some((r) => r.test(t))) parts.push(t);
  }
  if (image) parts.push('(image)');
  return parts.join('\n\n');
}

function codexOutput(output: unknown): string {
  if (typeof output === 'string') {
    const s = output.trim();
    if (s.startsWith('{')) {
      try {
        const o = JSON.parse(s);
        if (typeof o.output === 'string') return o.output;
      } catch {
        // plain text
      }
    }
    return output;
  }
  return blocksText(output);
}

function codexRecord(rec: any, offset: number, meta: ParseMeta): AgentEvent[] {
  const at = typeof rec.timestamp === 'string' ? rec.timestamp : undefined;
  const p = rec.payload && typeof rec.payload === 'object' ? rec.payload : {};
  const ev = (i: number, e: Omit<AgentEvent, 'id' | 'at'>): AgentEvent => ({ id: `${offset}:${i}`, at, ...e });
  switch (rec.type) {
    case 'session_meta':
      if (typeof p.cwd === 'string' && !meta.cwd) meta.cwd = p.cwd;
      if (typeof p.originator === 'string' && !meta.originator) meta.originator = p.originator;
      if (typeof p.thread_source === 'string' && !meta.threadSource) meta.threadSource = p.thread_source;
      if (!meta.startedAt) meta.startedAt = typeof p.timestamp === 'string' ? p.timestamp : at;
      return [];
    case 'turn_context': {
      if (typeof p.model === 'string') meta.model = p.model;
      if (typeof (p.effort ?? p.reasoning_effort) === 'string') meta.effort = p.effort ?? p.reasoning_effort;
      if (typeof p.cwd === 'string' && !meta.cwd) meta.cwd = p.cwd;
      const sandbox = typeof p.sandbox_policy === 'string' ? p.sandbox_policy : (p.sandbox_policy?.type ?? p.sandbox_policy?.mode);
      if (typeof sandbox === 'string' && /^[a-z-]{1,40}$/.test(sandbox)) meta.sandbox = sandbox;
      if (typeof p.approval_policy === 'string' && /^[a-z-]{1,40}$/.test(p.approval_policy)) meta.approval = p.approval_policy;
      return [];
    }
    case 'compacted':
      return [ev(0, { role: 'system', kind: 'status', text: 'Context compacted' })];
    case 'response_item':
      switch (p.type) {
        case 'message': {
          if (p.role !== 'user' && p.role !== 'assistant') return [];
          const text = p.role === 'user' ? codexUserText(p.content) : blocksText(p.content);
          if (!text.trim()) return [];
          const handed = p.role === 'user' ? handoffText(text) : undefined;
          if (handed !== undefined) return [ev(0, { role: 'user', kind: 'text', ...cap(handed || '(empty handoff)'), handoff: true, from: 'Lattice Aspect' })];
          if (p.role === 'user' && meta.firstUserText === undefined) meta.firstUserText = text.trim();
          return [ev(0, { role: p.role, kind: 'text', ...cap(text) })];
        }
        case 'reasoning': {
          const s = Array.isArray(p.summary) ? p.summary.map((x: any) => (typeof x?.text === 'string' ? x.text : '')).filter(Boolean).join('\n\n') : '';
          return s.trim() ? [ev(0, { role: 'assistant', kind: 'thinking', ...cap(s, 4000) })] : [];
        }
        case 'function_call':
          return [ev(0, { role: 'assistant', kind: 'tool_call', tool: { name: p.namespace ? `${p.namespace}.${p.name}` : String(p.name ?? 'tool'), callId: p.call_id, summary: cap(summarizeToolInput(p.arguments), SUMMARY_CAP).text } })];
        case 'custom_tool_call':
          return [ev(0, { role: 'assistant', kind: 'tool_call', tool: { name: String(p.name ?? 'tool'), callId: p.call_id, summary: cap(summarizeToolInput(p.input), SUMMARY_CAP).text } })];
        case 'local_shell_call':
          return [ev(0, { role: 'assistant', kind: 'tool_call', tool: { name: 'shell', callId: p.call_id, summary: cap(Array.isArray(p.action?.command) ? p.action.command.join(' ') : '', SUMMARY_CAP).text } })];
        case 'function_call_output':
        case 'custom_tool_call_output':
        case 'local_shell_call_output':
          return [ev(0, { role: 'tool', kind: 'tool_result', tool: { name: '', callId: p.call_id }, ...cap(codexOutput(p.output) || '(no output)', TOOL_CAP) })];
        case 'agent_message': {
          const t = blocksText(p.content);
          return t.trim() ? [ev(0, { role: 'system', kind: 'text', sidechain: true, ...cap(`${p.author ?? 'agent'} to ${p.recipient ?? 'agent'}\n${t}`) })] : [];
        }
        default:
          return [];
      }
    case 'event_msg':
      switch (p.type) {
        case 'task_started':
          meta.turnOpen = true;
          meta.lastTurnEventAt = at;
          return [ev(0, { role: 'system', kind: 'status', text: 'Turn started' })];
        case 'task_complete':
          meta.turnOpen = false;
          meta.lastTurnEventAt = at;
          meta.approvalRequest = undefined;
          return [ev(0, { role: 'system', kind: 'status', text: 'Turn complete' })];
        case 'turn_aborted':
          meta.turnOpen = false;
          meta.lastTurnEventAt = at;
          meta.approvalRequest = undefined;
          return [ev(0, { role: 'system', kind: 'status', text: p.reason === 'interrupted' ? 'Turn interrupted' : 'Turn aborted' })];
        case 'thread_settings_applied': {
          const m = p.thread_settings?.model;
          if (typeof m === 'string') meta.model = m;
          const e = p.thread_settings?.reasoning_effort ?? p.thread_settings?.effort;
          if (typeof e === 'string') meta.effort = e;
          return [];
        }
        case 'error':
        case 'stream_error': {
          const code = [p.codex_error_info, p.error_code, p.code].find((x) => typeof x === 'string' && /^[A-Za-z_]{2,60}$/.test(x)) as string | undefined;
          return [ev(0, { role: 'system', kind: 'error', isError: true, ...(code ? { errorCode: code.toLowerCase() } : {}), ...cap(String(p.message ?? 'error'), 2000) })];
        }
        default:
          // an approval or input request (Codex records these only for threads that ask; unseen on this machine so far)
          if (typeof p.type === 'string' && /approval_request|request_user_input|elicitation/.test(p.type)) meta.approvalRequest = { at, type: p.type };
          return [];
      }
    default:
      return [];
  }
}

/** Parse complete JSONL lines into events, updating `meta` with what the records reveal. Bad lines are skipped. */
export function parseLines(provider: AgentProvider, lines: Line[], meta: ParseMeta): AgentEvent[] {
  const out: AgentEvent[] = [];
  for (const l of lines) {
    if (!l.text.startsWith('{')) continue;
    let rec: any;
    try {
      rec = JSON.parse(l.text);
    } catch {
      continue;
    }
    out.push(
      ...(provider === 'claude'
        ? claudeRecord(rec, l.offset, meta)
        : provider === 'antigravity' && rec.type !== 'event_msg' && rec.type !== 'session_meta'
          ? parseAntigravityRecord(rec, l.offset, meta)
          : provider === 'grok' && rec.type !== 'event_msg' && rec.type !== 'session_meta'
            ? parseGrokRecord(rec, l.offset, meta)
            : codexRecord(rec, l.offset, meta)),
    );
  }
  return out;
}

// ------------------------------------------------------------------ facts for the agent list (cached)

export interface FileFacts {
  meta: ParseMeta;
  preview?: AgentSummary['preview'];
  /** Absolute paths named in the session's tool calls, newest first: where it has been working. */
  paths?: string[];
  /** What the end of the transcript shows, for the attention list (signals.ts). Server-side only. */
  tail?: TailSignals;
}

/** The shape of a transcript's end: what it last did, and anything still open there. */
export interface TailSignals {
  lastEvent?: { at?: string; role: AgentEvent['role']; kind: AgentEvent['kind'] };
  lastAssistantText?: { id: string; at?: string; text: string };
  /** The newest user message (a prompt, a relayed message or a handoff). */
  lastUser?: { id: string; at?: string };
  /** A tool call with no result after it yet: a long build or test can be quiet without being stuck. */
  openTool?: { id: string; name: string; at?: string };
  /** The newest error after the newest user message. */
  error?: { id: string; at?: string; text: string; code?: string };
  compactedAt?: string;
  /** The newest interruption or abort the transcript recorded. */
  stopped?: { id: string; at?: string; text: string };
  /** The newest tool call that edits files. */
  write?: { at?: string; tool: string };
  /** The Claude desktop app's next-step box, when its newest use asked a question marked as stopping the session's
   * work (`blocked: true`) and no message has come in since (2026-11-03). */
  blockedAsk?: { id: string; at?: string; text: string };
}

/** The Claude desktop app's end-of-turn tool: its recap, and a question when the next move is the user's. */
export const NEXT_STEP_TOOL = 'mcp__ccd_turn__wrap_up';

const WRITE_TOOLS = /^(Edit|MultiEdit|Write|NotebookEdit|apply_patch|str_replace_based_edit_tool|write_file|create_file)$|\.(apply_patch|write_file)$/;

/** Read the end of a transcript for open tool calls, errors, stops and the last words, newest wins. */
export function tailSignals(events: AgentEvent[]): TailSignals {
  const out: TailSignals = {};
  const results = new Set<string>();
  let nextStepSeen = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.sidechain) continue;
    if (!out.lastEvent) out.lastEvent = { at: e.at, role: e.role, kind: e.kind };
    if (e.kind === 'tool_result' && e.tool?.callId) results.add(e.tool.callId);
    if (e.kind === 'tool_call') {
      if (!out.write && e.tool && WRITE_TOOLS.test(e.tool.name)) out.write = { at: e.at, tool: e.tool.name };
      // only the newest next-step box counts, and only while nothing has come in after it
      if (e.tool?.name === NEXT_STEP_TOOL && !nextStepSeen) {
        nextStepSeen = true;
        if (e.tool.ask && !out.lastUser) out.blockedAsk = { id: e.id, at: e.at, text: e.tool.ask };
      }
      if (out.openTool === undefined && !out.lastAssistantText && e.tool?.callId && !results.has(e.tool.callId)) out.openTool = { id: e.id, name: e.tool.name, at: e.at };
    }
    if (e.role === 'assistant' && e.kind === 'text' && !out.lastAssistantText && e.text) out.lastAssistantText = { id: e.id, at: e.at, text: e.text.slice(0, 600) };
    if (e.role === 'user' && e.kind === 'text' && !out.lastUser) out.lastUser = { id: e.id, at: e.at };
    if (e.kind === 'error' && !out.error && !out.lastUser) out.error = { id: e.id, at: e.at, text: (e.text ?? '').slice(0, 300), ...(e.errorCode ? { code: e.errorCode } : {}) };
    if (e.kind === 'status' && !out.compactedAt && /compacted/i.test(e.text ?? '')) out.compactedAt = e.at;
    if (e.kind === 'status' && !out.stopped && /interrupted|aborted/i.test(e.text ?? '')) out.stopped = { id: e.id, at: e.at, text: e.text ?? '' };
  }
  return out;
}

const PATH_RE = /[A-Za-z]:[\\/][^\s"'`<>|*?]+/g;
const MAX_PATHS = 200;

/** Absolute Windows paths in tool-call summaries (file paths, commands, searches), in order. */
export function pathsIn(events: AgentEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.kind !== 'tool_call' || !e.tool?.summary) continue;
    for (const m of e.tool.summary.matchAll(PATH_RE)) {
      const p = m[0].replace(/[),.;:\]}]+$/, '');
      if (p.length > 3) out.push(p);
    }
  }
  return out;
}

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 96 * 1024;
const DEEP_BYTES = 8 * 1024 * 1024;
type Tuning = { model?: string; effort?: string; sandbox?: string; approval?: string };
type FactsEntry = { mtimeMs: number; size: number; head?: ParseMeta; headPaths?: string[]; tuning: Tuning; facts: FileFacts };
const factsCache = new Map<string, FactsEntry>();

/**
 * A read the facts routine asks for: complete lines in [start, end), the window of lines before `before`, or only that
 * window's lines that contain one of `match`. The routine is written once (factsSteps) and driven either with
 * synchronous reads (factsFor) or with fs.promises reads (factsForAsync), so both give the same facts.
 */
type FactsRead = { start: number; end: number } | { before: number; maxBytes: number; match?: string[] } | { pause: true };

function readFor(file: string, r: FactsRead): Line[] {
  if ('pause' in r) return [];
  if ('start' in r) return readLines(file, r.start, r.end).lines;
  return r.match ? readMatchingBefore(file, r.before, r.maxBytes, r.match) : readWindowBefore(file, r.before, r.maxBytes).lines;
}

async function readForAsync(file: string, r: FactsRead, slice: LoopSlice): Promise<Line[]> {
  if ('pause' in r) {
    await slice.pause();
    return [];
  }
  // awaiting the read gives the loop its turn, so the splitting or search of what it brings begins a new slice; an
  // empty range reads nothing and is answered at once
  if ('start' in r ? r.end > r.start : r.before > 0) slice.restart();
  if ('start' in r) return (await readLinesAsync(file, r.start, r.end)).lines;
  return r.match ? readMatchingBeforeAsync(file, r.before, r.maxBytes, r.match) : (await readWindowBeforeAsync(file, r.before, r.maxBytes)).lines;
}

/** Head facts (cwd, origin, first prompt) are read once; tail facts (title, model, preview, turn state) on change. */
export function factsFor(f: TranscriptFile): FileFacts {
  const hit = factsCache.get(f.file);
  if (hit && hit.mtimeMs === f.mtimeMs && hit.size === f.size) return hit.facts;
  const steps = factsSteps(f, hit);
  let step = steps.next();
  while (!step.done) {
    let lines: Line[];
    try {
      lines = readFor(f.file, step.value);
    } catch (err) {
      step = steps.throw(err);
      continue;
    }
    step = steps.next(lines);
  }
  return step.value;
}

/**
 * factsFor without blocking the event loop: the same facts and cache, with every read through fs.promises and the
 * parsing cut into slices of `slice` (the agents list passes the one its whole scan shares).
 */
export async function factsForAsync(f: TranscriptFile, slice = new LoopSlice()): Promise<FileFacts> {
  const hit = factsCache.get(f.file);
  if (hit && hit.mtimeMs === f.mtimeMs && hit.size === f.size) return hit.facts;
  const steps = factsSteps(f, hit, slice);
  let step = steps.next();
  while (!step.done) {
    let lines: Line[];
    try {
      lines = await readForAsync(f.file, step.value, slice);
    } catch (err) {
      step = steps.throw(err);
      continue;
    }
    step = steps.next(lines);
  }
  return step.value;
}

/**
 * parseLines a line at a time, asking for a pause whenever the async driver's slice is used up, so a deep look that
 * matched thousands of records still gives the loop back (the async driver waits for the loop's next turn; the sync one
 * passes no slice and parses straight through). The slice is checked after every line and counts from the last pause or
 * read, so the splitting or byte search of what the read brought counts too (upgrade plan 1.4, 2026-11-10: the look
 * back's search ran 2.5 ms, a slice of 64 lines up to 3.3 ms, and with the pause taken as one setImmediate from the poll
 * phase the list held the loop for about 21 ms at a stretch). parseLines handles each line on its own against the shared
 * meta, so the slices give exactly its result.
 */
function* parseInSlices(provider: AgentProvider, lines: Line[], meta: ParseMeta, slice?: LoopSlice): Generator<FactsRead, AgentEvent[], Line[]> {
  if (!slice) return parseLines(provider, lines, meta);
  const out: AgentEvent[] = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(...parseLines(provider, lines.slice(i, i + 1), meta));
    if (slice.due) yield { pause: true };
  }
  return out;
}

function* factsSteps(f: TranscriptFile, hit: FactsEntry | undefined, slice?: LoopSlice): Generator<FactsRead, FileFacts, Line[]> {
  let readHead = hit?.head;
  let headPaths = hit?.headPaths ?? [];
  if (!readHead) {
    try {
      const h: ParseMeta = {};
      headPaths = pathsIn(yield* parseInSlices(f.provider, yield { start: 0, end: Math.min(f.size, HEAD_BYTES) }, h, slice));
      readHead = h;
    } catch {
      // unreadable right now (it may be mid-write): try again on the next look
    }
  }
  const head = readHead ?? {};
  const tailMeta: ParseMeta = {};
  let events: AgentEvent[] = [];
  try {
    events = yield* parseInSlices(f.provider, yield { before: f.size, maxBytes: TAIL_BYTES }, tailMeta, slice);
  } catch {
    events = [];
  }
  // The tail can be a single huge tool result that names no model. Keep what an earlier look found,
  // or look further back once, so the session's model and reasoning level stay known.
  const tuning: Tuning = tailMeta.model ? { model: tailMeta.model, effort: tailMeta.effort, sandbox: tailMeta.sandbox, approval: tailMeta.approval } : f.size > TAIL_BYTES ? (hit?.tuning ?? (yield* deepTuning(f, slice))) : {};
  // Only prompts carry the mode, and a long turn can leave none in the tail: keep what an earlier look found, or look
  // further back once.
  const permissionMode = tailMeta.permissionMode ?? (f.size > TAIL_BYTES ? (hit?.facts.meta.permissionMode ?? (yield* deepPermissionMode(f, slice))) : undefined) ?? head.permissionMode;
  const meta: ParseMeta = {
    ...head,
    cwd: head.cwd ?? tailMeta.cwd,
    entrypoint: head.entrypoint ?? tailMeta.entrypoint,
    title: tailMeta.title ?? head.title,
    model: tuning.model ?? head.model,
    effort: tailMeta.effort ?? tuning.effort ?? head.effort,
    sandbox: tailMeta.sandbox ?? tuning.sandbox ?? head.sandbox,
    approval: tailMeta.approval ?? tuning.approval ?? head.approval,
    costUsd: tailMeta.costUsd ?? head.costUsd,
    turnOpen: tailMeta.turnOpen ?? head.turnOpen,
    lastTurnEventAt: tailMeta.lastTurnEventAt ?? head.lastTurnEventAt,
    permissionMode,
    quota: tailMeta.quota ?? hit?.facts.meta.quota ?? head.quota,
    approvalRequest: tailMeta.turnOpen === false ? undefined : (tailMeta.approvalRequest ?? head.approvalRequest),
  };
  const last = [...events].reverse().find((e) => !e.sidechain && (e.kind === 'text' || e.kind === 'tool_call' || e.kind === 'error'));
  const preview = last
    ? {
        role: last.role,
        kind: last.kind,
        at: last.at,
        text: (last.kind === 'tool_call' ? `${last.tool?.name ?? 'tool'}: ${last.tool?.summary ?? ''}` : last.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 220),
      }
    : undefined;
  const paths = Array.from(new Set([...pathsIn(events).reverse(), ...headPaths.slice().reverse()])).slice(0, MAX_PATHS);
  const facts: FileFacts = { meta, preview, ...(paths.length ? { paths } : {}), tail: tailSignals(events) };
  factsCache.set(f.file, { mtimeMs: f.mtimeMs, size: f.size, head: readHead, headPaths, tuning, facts });
  return facts;
}

/** The newest model, reasoning level and (Codex) permissions named in the last few megabytes; only records that mention them are parsed. */
function* deepTuning(f: TranscriptFile, slice?: LoopSlice): Generator<FactsRead, Tuning, Line[]> {
  try {
    const lines = yield { before: f.size, maxBytes: DEEP_BYTES, match: ['"model"', '"model_id"', 'effort"'] };
    const meta: ParseMeta = {};
    yield* parseInSlices(f.provider, lines, meta, slice);
    return { model: meta.model, effort: meta.effort, sandbox: meta.sandbox, approval: meta.approval };
  } catch {
    return {};
  }
}

function* deepPermissionMode(f: TranscriptFile, slice?: LoopSlice): Generator<FactsRead, string | undefined, Line[]> {
  try {
    const lines = yield { before: f.size, maxBytes: DEEP_BYTES, match: ['"permissionMode"'] };
    const meta: ParseMeta = {};
    yield* parseInSlices(f.provider, lines, meta, slice);
    return meta.permissionMode;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------ Codex thread names

let nameIndex: { file: string; mtimeMs: number; names: Map<string, string> } | undefined;

/** Thread names Codex keeps in <CODEX_HOME>/session_index.jsonl (id, thread_name, updated_at). */
export function codexThreadNames(dirs: AgentDirs): Map<string, string> {
  const file = path.join(path.dirname(dirs.codexSessions), 'session_index.jsonl');
  const st = safeStat(file);
  if (!st) return new Map();
  if (nameIndex && nameIndex.file === file && nameIndex.mtimeMs === st.mtimeMs) return nameIndex.names;
  const names = new Map<string, string>();
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const r = JSON.parse(line);
        if (typeof r.id === 'string' && typeof r.thread_name === 'string' && r.thread_name.trim()) names.set(r.id.toLowerCase(), r.thread_name.trim());
      } catch {
        // skip a bad line
      }
    }
  } catch {
    // unreadable index: no names
  }
  nameIndex = { file, mtimeMs: st.mtimeMs, names };
  return names;
}

// ------------------------------------------------------------------ small fs helpers

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function safeStat(p: string): fs.Stats | undefined {
  try {
    return fs.statSync(p);
  } catch {
    return undefined;
  }
}

async function safeReaddirAsync(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

async function safeStatAsync(p: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.stat(p);
  } catch {
    return undefined;
  }
}

function isDir(p: string): boolean {
  return safeStat(p)?.isDirectory() ?? false;
}

// ------------------------------------------------------------------ an agent's own plan

// a plan tool's call, or a TaskCreate's result naming its task (Claude Code's task tools, 2026-12-01: shared/plan.ts)
const PLAN_LINE = /"(?:TodoWrite|update_plan|mcp__ccd_turn__update_plan|mcp__ccd_turn__wrap_up|TaskCreate|TaskUpdate)"|Task #[^\s"]+ created successfully/;
/** Bytes read back for a first look at a transcript: enough for most, then far enough for a plan written long ago. */
const PLAN_WINDOWS = [3_000_000, 24_000_000];
interface PlanScan { offset: number; steps?: PlanStep[]; at?: string; calls: Set<string>; board: TaskBoard }
const planScans = new Map<string, PlanScan>();
const scanHolds = (scan: PlanScan) => !!scan.steps || scan.board.tasks.size > 0 || scan.board.pending.size > 0;

function scanPlanLines(provider: AgentProvider, lines: Line[], scan: PlanScan): void {
  const apply = (name: unknown, input: unknown, id: unknown, at: unknown) => {
    if (!isPlanTool(name)) return;
    // the desktop app's calls are changes to the list, so one call seen twice must not count twice
    if (typeof id === 'string') {
      if (scan.calls.has(id)) return;
      scan.calls.add(id);
    }
    const next = foldPlan(scan.steps, name, input);
    if (next !== scan.steps) {
      scan.steps = next;
      scan.at = typeof at === 'string' ? at : scan.at;
    }
  };
  for (const line of lines) {
    // a failed TaskCreate's result carries no task words: it is read while a create waits for its result
    if (!PLAN_LINE.test(line.text) && !(provider === 'claude' && scan.board.pending.size && line.text.includes('"is_error":true'))) continue;
    let o: any;
    try {
      o = JSON.parse(line.text);
    } catch {
      continue;
    }
    if (provider === 'claude') {
      // a sub-agent's list is its own, not this agent's
      if (o?.isSidechain === true || !Array.isArray(o?.message?.content)) continue;
      for (const b of o.message.content) {
        if (b?.type === 'tool_use' && isTaskTool(b.name)) { if (taskCall(scan.board, b.name, b.input, b.id) && typeof o.timestamp === 'string') scan.at = o.timestamp; }
        else if (b?.type === 'tool_use') apply(b.name, b.input, b.id, o.timestamp);
        else if (b?.type === 'tool_result' && taskResult(scan.board, b.tool_use_id, b.content, b.is_error === true) && typeof o.timestamp === 'string') scan.at = o.timestamp;
      }
    } else {
      const p = o?.payload ?? o;
      if (p?.type === 'function_call') apply(p.name, p.arguments, p.call_id, o.timestamp);
    }
  }
}

/**
 * The plan a session's transcript records, or undefined. Read only. A session is polled while its conversation is shown,
 * so each transcript is read back once (from the end, as far as its latest whole list) and after that only what was added.
 */
export function planInTranscript(provider: AgentProvider, file: string): AgentPlan | undefined {
  const size = fs.statSync(file).size;
  let scan = planScans.get(file);
  if (!scan || size < scan.offset) {
    for (const bytes of PLAN_WINDOWS) {
      const win = readWindowBefore(file, size, bytes);
      scan = { offset: win.end, calls: new Set(), board: taskBoard() };
      scanPlanLines(provider, win.lines, scan);
      if (scanHolds(scan) || win.start === 0) break;
    }
    if (planScans.size >= 200) planScans.delete(planScans.keys().next().value!);
    planScans.set(file, scan!);
  } else if (size > scan.offset) {
    const win = readLines(file, scan.offset, size);
    scanPlanLines(provider, win.lines, scan);
    scan.offset = win.end;
  }
  const found = planScans.get(file)!, steps = planSteps(found.steps, found.board);
  return steps?.length ? { steps, ...(found.at ? { at: found.at } : {}) } : undefined;
}
