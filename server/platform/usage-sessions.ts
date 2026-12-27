import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { AgentDirs } from '../agents/transcripts.js';
import { SESSION_ID_RE } from '../agents/transcripts.js';
import { localDay } from '../../shared/usage-analytics.js';
import { invalidateHours, modelId, nativeKey, sampleOf, stampId, usageId, type NativeFile, type NativeSample } from './usage-evidence.js';
import { AntigravityHistory } from './usage-antigravity.js';
import { openCodeFile, readOpenCode } from './usage-opencode.js';
import type { Attribution } from './usage-evidence.js';
import { LoopSlice } from '../lib/loop-yield.js';
import { TOKEN_FIELDS, TOKEN_KEEP_DAYS, dayOf, keyNames, type TokenCounts, type TokenDayRuntime, type TokenSource } from '../../shared/usage-tokens.js';

/**
 * Token activity from Claude Code's and Codex's own session files (2026-11-20; the owner: "Activity counts are not updating
 * token counts"). He does most of his work in the two CLIs and their apps, outside Agentic OS, so counting only the turns
 * the app runs left every row empty. Both tools write every model response's usage to the session files Agentic OS
 * already reads read-only (server/agents/transcripts.ts): this reads those, every session on the PC (the ones the app
 * runs included), so for these two runtimes the files are the one source and nothing is counted from managed turns.
 *
 * What is read, as measured on the owner's PC on 2026-11-20 (key names and numbers only; nothing else was kept):
 * - Claude Code: `<projects>/<project>/<session>.jsonl` and its sub-agents' `<session>/subagents/**.jsonl` (workflows'
 *   agents in `subagents/workflows/<run>/`). An assistant line carries `message.usage` (input_tokens,
 *   cache_read_input_tokens, cache_creation_input_tokens, output_tokens; input excludes the cache) and `message.id`. One
 *   response is written as consecutive lines, one per content block, with the same id, its output growing (16,153 of
 *   58,451 repeats grew, none shrank; every repeat came straight after its id), so each id counts once, at its largest.
 *   No id was seen in two files. A turn is a prompt the person sent: a user line of the session's own file that is not a tool result, a
 *   meta or compact record, and holds text of the person's once injected notices are taken out. Sub-agents' tokens count,
 *   never as turns. Claude Code's placeholder answers (model `<synthetic>`, an API error) are not responses.
 * - Codex: `<sessions>/YYYY/MM/DD/rollout-*.jsonl`. Since its 2026 builds each model response is a `token_usage_record`
 *   (`payload.usage`, with a `response_id`) followed by an `event_msg` `token_count` repeating it (145 of 146 equal) with
 *   the thread's cumulative `total_token_usage`. A file with records counts each record once by its response id; an older
 *   file without them counts the change of the cumulative total from one `token_count` to the next (a repeat is no
 *   change; a total that went down started again). Input there includes what was read from and written to the cache, so
 *   both are taken out of it. A turn is a `task_started` (or, in a file that has none, a `user_message`); a sub-agent's
 *   session (its `session_meta.source` names one) counts no turns.
 *
 * How it keeps the PC free (docs/DECISIONS.md, 2026-11-05: a full scan of these stores at startup had grown to 2 s of
 * blocked event loop): a pass on a timer, in the background, reads at most PASS_BYTES from where each file was left
 * (offset, size and modification time kept per file), the newest files first, giving the event loop back every 8 ms
 * (lib/loop-yield.ts). Nothing is read while the app is paused, files last written more than 90 days ago are not read, a
 * partial last line is left for the next pass, and a file that shrank or whose first bytes changed is read again from
 * its start, its earlier counts dropped. The first pass after the install reads the last 90 days a pass at a time. A
 * failure here never affects anything else: a file that cannot be read is tried again later, and a pass that throws is
 * logged. State: data/usage/tokens-sessions.json beside tokens.json, with that file's conventions (its own version, an
 * atomic write, nothing written while the data folder is read-only, another version not guessed at: read again).
 */

export const TOKEN_SESSIONS_VERSION = 1;
export const tokenSessionsFile = (dataDir: string) => path.join(dataDir, 'usage', 'tokens-sessions.json');
export type SessionRuntime = 'claude' | 'codex';
export const SESSION_RUNTIMES: readonly SessionRuntime[] = ['claude', 'codex'];

/** Bytes one pass reads at most: the first reading of 90 days goes a pass at a time. */
export const PASS_BYTES = 48 * 1024 * 1024;
/** When passes run: the first a while after the start, then on successive turns while there is a backlog, else every minute. */
export const PASS_TIMES = { firstMs: 30_000, readingMs: 0, steadyMs: 60_000 };
const CHUNK = 1024 * 1024;
/** A longer line is skipped (a tool's huge output; never a usage line in what was measured). */
const MAX_LINE = 16 * 1024 * 1024;
const HEAD_BYTES = 256;
// Retain evidence by calendar day. A busy tool must never evict another tool's reply keys.
const sampleFields = ['day', 'at', 'projectId', 'model', 'turn', 'response', 'turns', 'counted',
  'input', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'total'] as const;
function unpack(value: unknown) {
  if (!Array.isArray(value)) return sampleOf(value);
  const row: Record<string, unknown> = {};
  for (let i = 0; i < sampleFields.length; i++) if (value[i] != null) row[sampleFields[i]!] = value[i];
  return sampleOf(row);
}
const FAILS = 3;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
const clean = (c: TokenCounts): TokenCounts => Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)) as TokenCounts;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const RESPONSE_RE = /^\d{4}-\d{2}-\d{2}:[0-9a-f]{8}$/;
/** A file's short tag (its key hashed), for the Codex response ids it counted. */
const tagOf = (key: string) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);

// ------------------------------------------------------------------ what one line holds (pure, for the tests)

/** Claude Code's usage object, Anthropic's names: input excludes the cache; the total is the four parts. */
export function claudeUsage(u: Obj): TokenCounts {
  const input = num(u.input_tokens), cacheRead = num(u.cache_read_input_tokens), cacheWrite = num(u.cache_creation_input_tokens), output = num(u.output_tokens);
  const parts = [input, cacheRead, cacheWrite, output];
  return clean({ input, cacheRead, cacheWrite, output, total: parts.some((x) => x !== undefined) ? parts.reduce<number>((s, x) => s + (x ?? 0), 0) : undefined });
}

/** Codex's usage object as written (OpenAI's names): input includes what was read from and written to the cache. */
export function codexRaw(u: Obj): TokenCounts {
  return clean({ input: num(u.input_tokens), cacheRead: num(u.cached_input_tokens), cacheWrite: num(u.cache_write_input_tokens), output: num(u.output_tokens), reasoning: num(u.reasoning_output_tokens), total: num(u.total_tokens) });
}

/** Codex's raw parts as counts: input read fresh (the cache taken out of it); the total as reported, else input and output. */
export function codexCounts(raw: TokenCounts): TokenCounts {
  const input = raw.input === undefined ? undefined : Math.max(0, raw.input - (raw.cacheRead ?? 0) - (raw.cacheWrite ?? 0));
  return clean({ input, cacheRead: raw.cacheRead, cacheWrite: raw.cacheWrite, output: raw.output, reasoning: raw.reasoning, total: raw.total ?? (raw.input !== undefined || raw.output !== undefined ? (raw.input ?? 0) + (raw.output ?? 0) : undefined) });
}

/** Notices Claude Code puts in a user line that the person did not write. */
const INJECTED = /<(system-reminder|task-notification|local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr|user-prompt-submit-hook)>[\s\S]*?<\/\1>/g;

/** A Claude Code user record that is a prompt the person sent (typed, a slash command or a picture), not a tool result,
 * a meta or compact record, a sub-agent's, an interruption note or a notice Claude Code injected. */
export function claudePrompt(rec: Obj): boolean {
  if (rec.type !== 'user' || rec.isMeta === true || rec.isSidechain === true || rec.isCompactSummary === true || rec.isVisibleInTranscriptOnly === true) return false;
  const c = obj(rec.message)?.content;
  const blocks: unknown[] = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
  if (blocks.some((b) => obj(b)?.type === 'tool_result')) return false;
  let text = false;
  for (const b of blocks) {
    const o = obj(b);
    if (o?.type === 'image') return true;
    if (o?.type !== 'text' || typeof o.text !== 'string') continue;
    const said = o.text.replace(INJECTED, '').trim();
    if (said && !said.startsWith('[Request interrupted')) text = true;
  }
  return text;
}

const dayAt = (ts: unknown, fallback: number) => { const t = typeof ts === 'string' ? Date.parse(ts) : NaN; return dayOf(Number.isFinite(t) ? t : fallback); };
const parse = (buf: Buffer): Obj | undefined => { try { return obj(JSON.parse(buf.toString('utf8'))); } catch { return undefined; } };
const needle = (s: string) => Buffer.from(s, 'utf8');
const C_ASSISTANT = needle('"type":"assistant"'), C_USAGE = needle('"usage":'), C_USER = needle('"type":"user"'), C_TOOL_RESULT = needle('"tool_use_id"');
const X_NEEDLES = ['token_usage_record', 'token_count', 'task_started', 'user_message', 'session_meta', 'turn_context'].map((t) => needle(`"type":"${t}"`));

// ------------------------------------------------------------------ the state kept on disk

interface FileState {
  runtime: SessionRuntime;
  /** A sub-agent's transcript: its tokens count, never as turns. */
  sub?: true;
  /** Claude: the session the file is (its name); a line naming another session is counted in that one's file. */
  session?: string;
  size: number;
  mtimeMs: number;
  /** Read up to here: the end of the last whole line. */
  offset: number;
  /** A hash of the first bytes: a file whose start changed was replaced and is read again. */
  head?: string;
  /** Inside a line longer than MAX_LINE, which is skipped. */
  skipping?: true;
  /** The size at which only a partial last line was left (not read again until the file changes). */
  tail?: number;
  days: Record<string, TokenDayRuntime>;
  /** Optional v1 extension. During bounded replay the old rollup remains visible until the offset catches up. */
  prior?: { until: number; days: Record<string, TokenDayRuntime> };
  samples?: NativeSample[];
  native?: string;
  projectId?: string;
  model?: string;
  turn?: string;
  /** One-based prompt order for copied older histories whose prompts have no stable id. */
  promptNumber?: number;
  /** Codex: per-response records or cumulative token counts; the last cumulative total; which mark counts a turn. */
  mode?: 'records' | 'counts';
  base?: TokenCounts;
  mark?: 'task' | 'user';
  noTurns?: true;
}

interface SessionsFile {
  version: typeof TOKEN_SESSIONS_VERSION;
  /** When the first pass ran, and when the last 90 days had all been read the first time. */
  startedAt?: string;
  readAt?: string;
  files: Record<string, FileState>;
  /** The counts of files that are gone (Claude Code deletes old transcripts), kept for the days they cover. */
  retired: Partial<Record<SessionRuntime, Record<string, TokenDayRuntime>>>;
  /** The key names real sessions carried (names only), for "not yet seen". */
  names: Partial<Record<SessionRuntime, { seenAt: string; keys: string[] }>>;
  /** Deduplication keys, including legacy Codex response ids, as "<day>:<file tag>", so a response is never counted twice (a copied history in
   * another file), and a file read again from its start gives its own back. */
  responses: Record<string, string>;
}

const empty = (): SessionsFile => ({ version: TOKEN_SESSIONS_VERSION, files: {}, retired: {}, names: {}, responses: {} });
const isRuntime = (v: unknown): v is SessionRuntime => v === 'claude' || v === 'codex';
const COUNT_FIELDS = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'total'] as const;

function countsOf(v: unknown): TokenCounts {
  const o = obj(v), out: TokenCounts = {};
  if (o) for (const f of COUNT_FIELDS) { const n = num(o[f]); if (n !== undefined) out[f] = n; }
  return out;
}
function bucketOf(v: unknown): TokenDayRuntime | undefined {
  const o = obj(v), turns = num(o?.turns), counted = num(o?.counted);
  if (!o || turns === undefined) return undefined;
  return { turns, counted: counted ?? 0, ...countsOf(o) };
}
function daysOf(v: unknown): Record<string, TokenDayRuntime> {
  const out: Record<string, TokenDayRuntime> = {};
  for (const [d, b] of Object.entries(obj(v) ?? {})) { const bucket = bucketOf(b); if (DAY_RE.test(d) && bucket) out[d] = bucket; }
  return out;
}
function fileOf(v: unknown): FileState | undefined {
  const o = obj(v);
  if (!o || !isRuntime(o.runtime)) return undefined;
  const size = num(o.size), mtimeMs = typeof o.mtimeMs === 'number' && Number.isFinite(o.mtimeMs) ? o.mtimeMs : undefined, offset = num(o.offset);
  if (size === undefined || mtimeMs === undefined || offset === undefined) return undefined;
  const st: FileState = { runtime: o.runtime, size, mtimeMs, offset, days: daysOf(o.days) };
  if (Array.isArray(o.samples)) st.samples = o.samples.map(unpack).filter((s): s is NativeSample => !!s);
  const prior = obj(o.prior);
  if (prior && num(prior.until) !== undefined) st.prior = { until: num(prior.until)!, days: daysOf(prior.days) };
  st.native = usageId(o.native);
  st.turn = usageId(o.turn);
  st.promptNumber = num(o.promptNumber);
  st.projectId = usageId(o.projectId);
  st.model = modelId(o.model);
  if (o.sub === true) st.sub = true;
  if (typeof o.session === 'string' && SESSION_ID_RE.test(o.session)) st.session = o.session;
  if (typeof o.head === 'string' && /^[0-9a-f]{16,64}$/.test(o.head)) st.head = o.head;
  if (o.skipping === true) st.skipping = true;
  if (num(o.tail) !== undefined) st.tail = num(o.tail);
  if (o.mode === 'records' || o.mode === 'counts') st.mode = o.mode;
  if (o.base) st.base = countsOf(o.base);
  if (o.mark === 'task' || o.mark === 'user') st.mark = o.mark;
  if (o.noTurns === true) st.noTurns = true;
  return st;
}

function addTo(b: TokenDayRuntime, c: TokenCounts): void {
  for (const f of TOKEN_FIELDS) if (c[f] !== undefined) b[f] = (b[f] ?? 0) + c[f]!;
}
function merge(into: TokenDayRuntime, b: TokenDayRuntime): void {
  into.turns += b.turns; into.counted += b.counted; addTo(into, b);
}

/** One file found in a store. */
interface Listed { key: string; runtime: SessionRuntime; file: string; sub: boolean; session?: string; size: number; mtimeMs: number }

export interface PassResult {
  /** Why nothing was read: the app is paused, a pass is already running or the service stopped. */
  skipped?: 'paused' | 'stopped';
  files: number;
  bytes: number;
  ms: number;
  /** What is still to be read after this pass. */
  pendingFiles: number;
  pendingBytes: number;
}

export interface SessionTokensOptions {
  dataDir: string;
  /** The stores, as the agents service reads them (its AgentDirs). */
  dirs: () => Pick<AgentDirs, 'claudeProjects' | 'codexSessions' | 'antigravity'>;
  now?: () => number;
  readOnly?: () => boolean;
  /** Pause everything: a reason while paused, and no pass reads. */
  paused?: () => string | undefined;
  /** Passes on a timer (the real service); a test runs pass() itself. */
  background?: boolean;
  passBytes?: number;
  /** Construct a path-to-project lookup from in-memory workspace evidence once per pass. */
  projects?: () => (cwd: unknown) => string | undefined;
}

export class SessionTokens {
  private readonly file: string;
  private readonly now: () => number;
  private readonly passBytes: number;
  private data: SessionsFile;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private wakePending = false;
  private running?: Promise<PassResult>;
  private stopped = false;
  private dirty = false;

  private interrupted() {
    return this.stopped || !!this.opts.paused?.();
  }
  private pending?: { files: number; bytes: number };
  private byRuntime: Partial<Record<SessionRuntime, { files: number; bytes: number }>> = {};
  /** Lazily index a replay pass once, instead of scanning every response key per legacy file. */
  private claimsByFile?: Map<string, string[]>;
  private readonly failed = new Map<string, { size: number; mtimeMs: number; n: number }>();
  /** The kinds of usage line whose names this pass has recorded (once a pass each: names, not every line's). */
  private named = new Set<string>();
  /** The tag of the file being read. */
  private tag = '';
  private projectFor?: (cwd: unknown) => string | undefined;
  private readonly responseSamples = new Map<string, { file: FileState; sample: NativeSample }>();
  private unavailable = false;

  constructor(private readonly opts: SessionTokensOptions) {
    this.file = tokenSessionsFile(opts.dataDir);
    this.now = opts.now ?? Date.now;
    this.passBytes = opts.passBytes ?? PASS_BYTES;
    this.data = this.load();
  }

  private load(): SessionsFile {
    try {
      const v = obj(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      // another version is not guessed at: the files are read again (they are the source; this is where reading got to)
      if (!v || v.version !== TOKEN_SESSIONS_VERSION) return empty();
      const out = empty();
      for (const [k, f] of Object.entries(obj(v.files) ?? {})) { const st = fileOf(f); if (st && k.length <= 600) out.files[k] = st; }
      for (const [r, days] of Object.entries(obj(v.retired) ?? {})) if (isRuntime(r)) out.retired[r] = daysOf(days);
      for (const [r, n] of Object.entries(obj(v.names) ?? {})) {
        const o = obj(n);
        if (isRuntime(r) && o && typeof o.seenAt === 'string' && Array.isArray(o.keys)) out.names[r] = { seenAt: o.seenAt, keys: o.keys.filter((k): k is string => typeof k === 'string' && /^[A-Za-z0-9_.]{1,120}$/.test(k)).slice(0, 40) };
      }
      for (const [id, d] of Object.entries(obj(v.responses) ?? {})) if (id.length <= 120 && typeof d === 'string' && RESPONSE_RE.test(d)) out.responses[id] = d;
      // Older full indexes may already have lost keys and duplicated replies.
      // Replay those files under the existing byte budget and retain prior totals until caught up.
      if (!v.fullHistory && (Object.keys(out.responses).length >= 48000 ||
          Object.values(out.files).reduce((n, f) => n + (f.samples?.length ?? 0), 0) >= 48000)) {
        for (const file of Object.values(out.files)) delete file.samples;
        out.responses = {};
      }
      if (typeof v.startedAt === 'string') out.startedAt = v.startedAt;
      if (typeof v.readAt === 'string') out.readAt = v.readAt;
      return out;
    } catch {
      return empty();
    }
  }

  // Passes are serialized through run(), so the snapshot cannot change
  // between batches. Keep the same on-disk format in both directions.
  private *batches() {
    const { files, responses, ...end } = this.data;
    let group: Record<string, FileState> = {}, n = 0;
    for (const [key, file] of Object.entries(files)) {
      group[key] = { ...file, samples: file.samples ? [] : undefined };
      if (++n === 32) { yield { files: group }; group = {}; n = 0; }
    }
    if (n) yield { files: group };
    for (const [key, file] of Object.entries(files)) {
      const rows = file.samples ?? [];
      for (let i = 0; i < rows.length; i += 1024) yield { key, rows: rows.slice(i, i + 1024) };
    }
    let keys: Record<string, string> = {};
    n = 0;
    for (const key in responses) {
      keys[key] = responses[key]!;
      if (++n === 1024) { yield { responses: keys }; keys = {}; n = 0; }
    }
    if (n) yield { responses: keys };
    yield { end };
  }

  private async save(): Promise<void> {
    if (!this.dirty || this.opts.readOnly?.()) return;
    const tmp = this.file + '.tmp-' + crypto.randomUUID();
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const source = import.meta.url.endsWith('.ts');
      const entry = new URL(source ? './usage-index-worker.ts' : './usage-index-worker.js', import.meta.url);
      const batches = this.batches();
      await new Promise<void>((resolve, reject) => {
        const worker = new Worker(entry, { workerData: { tmp, fields: sampleFields }, execArgv: [] });
        let saved = false;
        worker.on('message', message => {
          if (message === 'saved') { saved = true; return; }
          try { worker.postMessage(batches.next().value); }
          catch (error) { void worker.terminate(); reject(error); }
        });
        worker.once('error', reject);
        worker.once('exit', code => {
          if (!code && saved) resolve();
          else reject(new Error('The usage index writer stopped before it finished.'));
        });
      });
      if (this.opts.readOnly?.()) return;
      await fs.promises.rename(tmp, this.file);
      this.dirty = false;
    } catch (err) {
      console.error('[agentic-os] token activity (session files) could not be saved:', (err as Error).message);
    } finally {
      await fs.promises.unlink(tmp).catch(() => undefined);
    }
  }

  /** Passes on the timer, from a while after the start (the real service only). */
  private external?: { at: number; day: string; result: ReturnType<typeof readOpenCode> };

  private readonly history = new AntigravityHistory();
  private agy?: { at: number; day: string; result: ReturnType<AntigravityHistory['read']> };

  antigravity() {
    const paused = () => this.stopped || !!this.opts.paused?.();
    if (!this.opts.background || paused()) return;
    const now = this.now(), day = dayOf(now);
    if (!this.agy || now - this.agy.at >= 60000 || this.agy.day !== day || now < this.agy.at)
      this.agy = { at: now, day, result: this.history.read(this.opts.dirs().antigravity, now, paused) };
    return this.agy.result;
  }

  openCode(source: Attribution) {
    const paused = () => this.stopped || !!this.opts.paused?.();
    if (!this.opts.background || paused()) return;
    const now = this.now(), day = dayOf(now);
    if (!this.external || now - this.external.at >= 60000 || this.external.day !== day || now < this.external.at)
      this.external = { at: now, day, result: readOpenCode(openCodeFile(), source, now, paused) };
    return this.external.result;
  }

  start(): void {
    if (!this.opts.background || this.timer || this.ticking || this.stopped) return;
    this.schedule(PASS_TIMES.firstMs);
  }

  /** Release may arrive while an interrupted pass is still saving. Let that tick own the next timer. */
  resume(): void {
    if (!this.opts.background || this.interrupted()) return;
    if (this.ticking) { this.wakePending = true; return; }
    if (this.timer) clearTimeout(this.timer);
    this.schedule(0);
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.ticking = true;
      void this.pass().then((r) => {
        this.ticking = false;
        if (this.stopped) return;
        const delay = this.wakePending ? 0 : r.pendingBytes > 0 && r.bytes > 0 ? PASS_TIMES.readingMs : PASS_TIMES.steadyMs;
        this.wakePending = false;
        this.schedule(this.interrupted() ? PASS_TIMES.steadyMs : delay);
      });
    }, ms);
    this.timer.unref?.();
  }

  /** Stops the timer; a pass at work stops at its next file or chunk, and is waited for. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
    if (this.dirty) await this.save();
  }

  /** One pass: reads what is new, up to the byte budget. A pass already at work is the one answered. Never throws. */
  pass(opts: { bytes?: number } = {}): Promise<PassResult> {
    if (this.running) return this.running;
    const run = this.run(opts.bytes ?? this.passBytes, opts.bytes !== undefined).catch((err): PassResult => {
      console.error('[agentic-os] token activity (session files): a pass failed:', (err as Error).message);
      return { files: 0, bytes: 0, ms: 0, pendingFiles: this.pending?.files ?? 0, pendingBytes: this.pending?.bytes ?? 0 };
    }).finally(() => { this.running = undefined; });
    this.running = run;
    return run;
  }

  private async run(budget: number, checkpoint: boolean): Promise<PassResult> {
    const t0 = performance.now();
    const idle = { files: 0, bytes: 0, ms: 0, pendingFiles: this.pending?.files ?? 0, pendingBytes: this.pending?.bytes ?? 0 };
    if (this.stopped) return { ...idle, skipped: 'stopped' };
    if (this.opts.paused?.()) return { ...idle, skipped: 'paused' };
    const slice = new LoopSlice();
    const now = this.now(), cutoffDay = localDay(now, 1 - TOKEN_KEEP_DAYS);
    const cutoff = new Date(cutoffDay + 'T00:00:00').getTime();
    this.projectFor = this.opts.projects?.();
    const listing = await this.list(slice);
    if (!listing || this.interrupted()) return { ...idle, skipped: this.stopped ? 'stopped' : 'paused' };
    const { listed, ok } = listing;
    let changed = false;
    const here = new Map(listed.map((f) => [f.key, f]));
    for (const [key, st] of Object.entries(this.data.files)) {
      const f = here.get(key);
      // a store that could not be listed is not taken as emptied
      if (!f && !ok[st.runtime]) continue;
      if (f && f.mtimeMs >= cutoff) continue;
      // gone (its counts stay for the days they cover), or last written before the window (so are all its days)
      // Keep a bounded tombstone with its offset. A temporarily missing file returning is not another session.
      if (!f && st.mtimeMs >= cutoff && Object.keys(st.prior?.days ?? st.days).some(day => day >= cutoffDay)) continue;
      delete this.data.files[key];
      changed = true;
    }
    for (const key of this.failed.keys()) if (!here.has(key)) this.failed.delete(key);
    const inWindow = listed.filter((f) => f.mtimeMs >= cutoff);
    const due = (f: Listed) => {
      const st = this.data.files[f.key], fail = this.failed.get(f.key);
      if (fail && fail.n >= FAILS && fail.size === f.size && fail.mtimeMs === f.mtimeMs) return false;
      return !st || !st.samples || st.size !== f.size || st.mtimeMs !== f.mtimeMs || (st.offset < f.size && st.tail !== f.size);
    };
    const queue = inWindow.filter(due).sort((a, b) => b.mtimeMs - a.mtimeMs);
    let left = budget, files = 0, bytes = 0;
    this.named.clear();
    this.claimsByFile = undefined;
    this.responseSamples.clear();
    // A partial index cannot be used, even if Pause clears before the queue starts.
    // Finish through the normal progress and checkpoint path without reading any file.
    let skipped: PassResult['skipped'];
    if (queue.length) for (const file of Object.values(this.data.files)) {
      if (this.interrupted()) { skipped = this.stopped ? 'stopped' : 'paused'; break; }
      for (const sample of file.samples ?? []) {
        if (sample.response) this.responseSamples.set(sample.response, { file, sample });
        if (slice.due) {
          await slice.pause();
          if (this.interrupted()) { skipped = this.stopped ? 'stopped' : 'paused'; break; }
        }
      }
      if (skipped) break;
      if (slice.due) await slice.pause();
    }
    for (const f of queue) {
      if (skipped || left <= 0 || this.stopped || this.opts.paused?.()) break;
      try {
        const n = await this.read(f, left, slice, cutoffDay);
        this.failed.delete(f.key);
        left -= n; bytes += n; files++; changed = true;
      } catch (err) {
        // tried again at the next pass, and set aside after a few tries until the file changes
        const was = this.failed.get(f.key);
        const n = was && was.size === f.size && was.mtimeMs === f.mtimeMs ? was.n + 1 : 1;
        this.failed.set(f.key, { size: f.size, mtimeMs: f.mtimeMs, n });
        if (n === 1) console.warn(`[agentic-os] token activity: a ${f.runtime === 'claude' ? 'Claude Code' : 'Codex'} session file could not be read (${(err as NodeJS.ErrnoException).code ?? 'error'}); it is tried again later`);
      }
      await slice.pauseIfDue();
    }
    if (this.prune(cutoffDay)) changed = true;
    let pendingFiles = 0, pendingBytes = 0;
    this.byRuntime = {};
    for (const f of inWindow) {
      if (!due(f)) continue;
      const st = this.data.files[f.key];
      const remaining = Math.max(0, f.size - (st?.samples && st.size <= f.size ? st.offset : 0));
      const queue = (this.byRuntime[f.runtime] ??= { files: 0, bytes: 0 });
      queue.files++; queue.bytes += remaining;
      pendingFiles++; pendingBytes += remaining;
    }
    if (!this.data.startedAt) { this.data.startedAt = new Date(now).toISOString(); changed = true; }
    if (!pendingBytes && !this.data.readAt) { this.data.readAt = new Date(now).toISOString(); changed = true; }
    this.pending = { files: pendingFiles, bytes: pendingBytes };
    this.unavailable = this.failed.size > 0 || Object.values(this.data.files).some(s => !ok[s.runtime]);
    this.responseSamples.clear();
    this.claimsByFile = undefined;
    this.projectFor = undefined;
    // A backlog is one scan split across turns. Keep reporting progress in
    // memory and checkpoint once drained, on interruption or at shutdown.
    this.dirty ||= changed;
    // A caller providing its own byte limit may reopen the reader for its next slice.
    if (this.dirty && (checkpoint || skipped || !pendingBytes || !bytes || this.interrupted())) await this.save();
    return { files, bytes, ms: Math.round(performance.now() - t0), pendingFiles, pendingBytes, ...(skipped ? { skipped } : {}) };
  }

  /** Every session file of the two stores, with its size and modification time. Names only are listed; nothing is opened. */
  private async list(slice: LoopSlice): Promise<{ listed: Listed[]; ok: Record<SessionRuntime, boolean> } | undefined> {
    const dirs = this.opts.dirs();
    const found: Array<Omit<Listed, 'size' | 'mtimeMs'>> = [];
    const ok: Record<SessionRuntime, boolean> = { claude: false, codex: false };
    const entries = async (dir: string) => { if (this.interrupted()) return; try { return await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return undefined; } };
    // Claude Code: <projects>/<project>/<session>.jsonl, and <projects>/<project>/<session>/subagents/<agent>.jsonl
    const projects = await entries(dirs.claudeProjects);
    if (projects) {
      ok.claude = true;
      for (const p of projects) {
        if (!p.isDirectory()) continue;
        const pdir = path.join(dirs.claudeProjects, p.name);
        for (const e of (await entries(pdir)) ?? []) {
          if (e.isFile() && e.name.endsWith('.jsonl')) {
            const session = e.name.slice(0, -'.jsonl'.length);
            if (SESSION_ID_RE.test(session)) found.push({ key: `claude:${p.name}/${e.name}`, runtime: 'claude', file: path.join(pdir, e.name), sub: false, session: session.toLowerCase() });
          } else if (e.isDirectory() && SESSION_ID_RE.test(e.name)) {
            // sub-agents' transcripts, workflows' agents among them (subagents/workflows/<run>/agent-*.jsonl); a workflow's
            // own journal beside them holds no usage line (measured), so it adds nothing
            const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
              for (const s of (await entries(dir)) ?? []) {
                if (s.isFile() && s.name.endsWith('.jsonl')) found.push({ key: `claude:${p.name}/${e.name}/${rel}${s.name}`, runtime: 'claude', file: path.join(dir, s.name), sub: true });
                else if (s.isDirectory() && depth < 3) await walk(path.join(dir, s.name), `${rel}${s.name}/`, depth + 1);
              }
            };
            await walk(path.join(pdir, e.name, 'subagents'), 'subagents/', 0);
          }
        }
        await slice.pauseIfDue();
      }
    }
    // Codex: <sessions>/YYYY/MM/DD/rollout-*.jsonl (every day: a resumed rollout is written in its first day's folder)
    const years = await entries(dirs.codexSessions);
    if (years) {
      ok.codex = true;
      for (const y of years.filter((d) => d.isDirectory() && /^\d{4}$/.test(d.name))) {
        for (const m of ((await entries(path.join(dirs.codexSessions, y.name))) ?? []).filter((d) => d.isDirectory() && /^\d{2}$/.test(d.name))) {
          for (const d of ((await entries(path.join(dirs.codexSessions, y.name, m.name))) ?? []).filter((x) => x.isDirectory() && /^\d{2}$/.test(x.name))) {
            const dir = path.join(dirs.codexSessions, y.name, m.name, d.name);
            for (const f of (await entries(dir)) ?? []) if (f.isFile() && /^rollout-.*\.jsonl$/.test(f.name)) found.push({ key: `codex:${y.name}/${m.name}/${d.name}/${f.name}`, runtime: 'codex', file: path.join(dir, f.name), sub: false });
          }
          await slice.pauseIfDue();
        }
      }
    }
    // Archiving moves a rollout without changing its name. Keep its original
    // key (including for older cumulative records) and prefer the active copy.
    if (path.basename(dirs.codexSessions) === 'sessions') {
      const archive = path.join(path.dirname(dirs.codexSessions), 'archived_sessions');
      const stat = await fs.promises.lstat(archive).catch(() => undefined);
      const active = new Set(found.filter(f => f.runtime === 'codex').map(f => path.basename(f.file)));
      if (stat?.isDirectory() && !stat.isSymbolicLink()) for (const f of (await entries(archive)) ?? []) {
        if (!f.isFile() || !/^rollout-.*\.jsonl$/.test(f.name) || active.has(f.name)) continue;
        const date = /^rollout-(\d{4})-(\d\d)-(\d\d)T/.exec(f.name);
        const folder = date ? date.slice(1).join('/') : 'archive';
        found.push({ key: 'codex:' + folder + '/' + f.name, runtime: 'codex', file: path.join(archive, f.name), sub: false });
        ok.codex = true;
      }
    }
    const listed: Listed[] = [];
    for (let i = 0; i < found.length; i += 64) {
      if (this.interrupted()) return;
      const part = found.slice(i, i + 64);
      const stats = await Promise.all(part.map((f) => fs.promises.stat(f.file).catch(() => undefined)));
      part.forEach((f, k) => { const st = stats[k]; if (st?.isFile()) listed.push({ ...f, size: st.size, mtimeMs: st.mtimeMs }); });
    }
    return { listed, ok };
  }

  /** Reads one file on from where it was left, up to `budget` bytes, whole lines only. Returns the bytes read. */
  private async read(f: Listed, budget: number, slice: LoopSlice, cutoffDay: string): Promise<number> {
    const handle = await fs.promises.open(f.file, 'r');
    try {
      let st: FileState | undefined = this.data.files[f.key];
      this.tag = tagOf(f.key);
      // shrunk, or its first bytes changed: replaced, so read again from the start and its earlier counts dropped (with the
      // Codex responses it had counted, which it is about to count again)
      let prior: FileState['prior'];
      if (st && (!st.samples || f.size < st.size || (st.size === f.size && st.mtimeMs !== f.mtimeMs) ||
          (st.head && f.size >= HEAD_BYTES && (await headOf(handle)) !== st.head))) {
        prior = st.prior ?? { until: Math.min(f.size, st.offset), days: st.days };
        for (const sample of st.samples ?? []) if (sample.response) this.responseSamples.delete(sample.response);
        st = undefined;
        if (!this.claimsByFile) {
          this.claimsByFile = new Map();
          for (const [id, v] of Object.entries(this.data.responses)) {
            const tag = v.slice(11);
            const list = this.claimsByFile.get(tag);
            if (list) list.push(id); else this.claimsByFile.set(tag, [id]);
            if (slice.due) await slice.pause();
          }
        }
        for (const id of this.claimsByFile.get(this.tag) ?? []) delete this.data.responses[id];
      }
      if (!st) st = this.data.files[f.key] = { runtime: f.runtime, size: 0, mtimeMs: 0, offset: 0, days: {}, prior, samples: [], native: nativeKey(f.runtime, f.session ?? f.key), ...(f.sub ? { sub: true as const } : {}), ...(f.session ? { session: f.session } : {}) };
      if (!st.head && f.size >= HEAD_BYTES) st.head = await headOf(handle);
      let pos = st.offset, read = 0;
      let carry: Buffer[] = [], carried = 0;
      // the budget may end inside a line: that line is read to its end, so every pass gets on (at most MAX_LINE past it)
      while (pos < f.size && (read < budget || carried > 0) && !this.interrupted()) {
        const want = Math.min(CHUNK, f.size - pos, read < budget ? budget - read : CHUNK);
        const buf = Buffer.allocUnsafe(want);
        slice.restart();
        const { bytesRead } = await handle.read(buf, 0, want, pos);
        if (!bytesRead || this.interrupted()) break;
        pos += bytesRead; read += bytesRead;
        const chunk = buf.subarray(0, bytesRead);
        let start = 0;
        if (st.skipping) {
          const nl = chunk.indexOf(10);
          if (nl < 0) { st.offset = pos; continue; }
          start = nl + 1; st.skipping = undefined;
        }
        let nl = chunk.indexOf(10, start);
        if (nl >= 0 && carried) {
          // the line begun in an earlier chunk ends here
          const line = Buffer.concat([...carry, chunk.subarray(start, nl)]);
          carry = []; carried = 0;
          this.line(st, line, f.mtimeMs, cutoffDay);
          // past the budget, only that line was being finished: the pass stops after it
          if (read - bytesRead >= budget) { st.offset = pos - bytesRead + nl + 1; break; }
          start = nl + 1; nl = chunk.indexOf(10, start);
        }
        for (; nl >= 0; nl = chunk.indexOf(10, start)) {
          if (nl > start) this.line(st, chunk.subarray(start, nl), f.mtimeMs, cutoffDay);
          start = nl + 1;
          if (slice.due) await slice.pause();
        }
        if (start < chunk.length) { carry.push(chunk.subarray(start)); carried += chunk.length - start; }
        st.offset = pos - carried;
        if (carried > MAX_LINE) { st.skipping = true; st.offset = pos; carry = []; carried = 0; }
        if (slice.due) await slice.pause();
      }
      st.size = f.size; st.mtimeMs = f.mtimeMs;
      // only a partial last line left at the end: not read again until the file changes
      if (carried > 0 && pos >= f.size) st.tail = f.size; else delete st.tail;
      if (st.prior && (st.offset >= st.prior.until || st.tail === f.size)) delete st.prior;
      return read;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private line(st: FileState, buf: Buffer, mtime: number, cutoffDay: string): void {
    if (st.runtime === 'claude') this.claudeLine(st, buf, mtime, cutoffDay);
    else this.codexLine(st, buf, mtime, cutoffDay);
  }

  private add(st: FileState, day: string, counts: TokenCounts, counted: number, timestamp: unknown, turns = 0, response?: string): void {
    const b = (st.days[day] ??= { turns: 0, counted: 0 });
    b.turns += turns; b.counted += counted;
    addTo(b, counts);
    const at = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
    const sample: NativeSample = { day, at: Number.isFinite(at) ? at : undefined, projectId: st.projectId, model: st.model, turn: st.turn, response, turns, counted, ...counts };
    (st.samples ??= []).push(sample);
    invalidateHours(st.samples);
    if (response) this.responseSamples.set(response, { file: st, sample });
  }

  private prompt(st: FileState, day: string, at: unknown, id?: string) {
    st.promptNumber = (st.promptNumber ?? 0) + 1;
    // No prompt text or content hash. A copy retains the session id, timestamp and ordinal.
    const fallback = typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at + ':' + st.promptNumber : undefined;
    const key = id ?? fallback;
    if (!key || this.claim('p.' + stampId(st.native + ':' + key), day)) this.add(st, day, {}, 0, at, 1);
  }

  private claim(key: string, day: string) {
    if (Object.hasOwn(this.data.responses, key)) return false;
    this.data.responses[key] = day + ':' + this.tag;
    return true;
  }

  /** A later block or correction replaces only growing fields, on the original day, even across a restart. */
  private correct(st: FileState, sample: NativeSample, parts: TokenCounts) {
    const bucket = st.days[sample.day];
    if (!bucket) return;
    if (st.samples) invalidateHours(st.samples);
    // A later Codex block may first supply cache detail. It reclassifies input, without growing the raw
    // input total. Preserve positive corrections in the provider's units before deriving fresh input.
    if (st.runtime === 'codex' && (sample.input !== undefined || parts.input !== undefined)) {
      const rawInput = (c: TokenCounts) => c.input === undefined ? 0 : c.input + (c.cacheRead ?? 0) + (c.cacheWrite ?? 0);
      const fresh = Math.max(0, Math.max(rawInput(sample), rawInput(parts)) -
        Math.max(sample.cacheRead ?? 0, parts.cacheRead ?? 0) - Math.max(sample.cacheWrite ?? 0, parts.cacheWrite ?? 0));
      bucket.input = (bucket.input ?? 0) + fresh - (sample.input ?? 0);
      sample.input = fresh;
    }
    for (const field of COUNT_FIELDS) {
      if (st.runtime === 'codex' && field === 'input') continue;
      const n = parts[field];
      if (n === undefined || (sample[field] !== undefined && n <= sample[field]!)) continue;
      bucket[field] = (bucket[field] ?? 0) + n - (sample[field] ?? 0);
      sample[field] = n;
    }
  }

  private seen(runtime: SessionRuntime, keys: string[], at: unknown): void {
    const kind = `${runtime}:${keys[0]?.split('.')[0]}`;
    if (this.named.has(kind) || !keys.length) return;
    this.named.add(kind);
    const was = this.data.names[runtime], stamp = typeof at === 'string' && Number.isFinite(Date.parse(at)) ? new Date(Date.parse(at)).toISOString() : new Date(this.now()).toISOString();
    this.data.names[runtime] = { seenAt: was?.seenAt && was.seenAt < stamp ? was.seenAt : stamp, keys: [...new Set([...(was?.keys ?? []), ...keys])].slice(0, 40) };
  }

  private claudeLine(st: FileState, buf: Buffer, mtime: number, cutoffDay: string): void {
    if (buf.indexOf(C_ASSISTANT) >= 0 && buf.indexOf(C_USAGE) >= 0) {
      const rec = parse(buf), m = obj(rec?.message), u = obj(m?.usage);
      if (!rec || rec.type !== 'assistant' || !m || !u) return;
      // Claude Code's own placeholder for an API error, not a model's response
      if (typeof m.model === 'string' && m.model.startsWith('<')) return;
      // a line of another session (a copied history) is counted in that session's own file
      if (st.session && typeof rec.sessionId === 'string' && rec.sessionId.toLowerCase() !== st.session) return;
      const parts = claudeUsage(u), id = typeof m.id === 'string' ? m.id.slice(0, 80) : undefined;
      const day = dayAt(rec.timestamp, mtime);
      if (day < cutoffDay) return;
      if (rec.cwd) st.projectId = this.projectFor?.(rec.cwd);
      st.model = modelId(m.model);
      const key = id && 'c.' + stampId(id);
      const hit = key ? this.responseSamples.get(key) : undefined;
      if (hit) this.correct(hit.file, hit.sample, parts);
      else this.add(st, day, parts, 1, rec.timestamp, 0, key);
      this.seen('claude', keyNames(u, 'usage'), rec.timestamp);
      return;
    }
    if (st.sub || buf.indexOf(C_USER) < 0 || buf.indexOf(C_TOOL_RESULT) >= 0) return;
    const rec = parse(buf);
    if (!rec || !claudePrompt(rec)) return;
    if (st.session && typeof rec.sessionId === 'string' && rec.sessionId.toLowerCase() !== st.session) return;
    const day = dayAt(rec.timestamp, mtime);
    if (rec.cwd) st.projectId = this.projectFor?.(rec.cwd);
    st.model = undefined;
    if (day >= cutoffDay) this.prompt(st, day, rec.timestamp, usageId(rec.uuid));
  }

  private codexLine(st: FileState, buf: Buffer, mtime: number, cutoffDay: string): void {
    if (!X_NEEDLES.some((n) => buf.indexOf(n) >= 0)) return;
    const rec = parse(buf);
    if (!rec) return;
    const p = obj(rec.payload) ?? {};
    if (rec.type === 'session_meta') {
      // a sub-agent's session: its tokens count, its turns are not the person's
      const source = obj(p.source);
      const id = usageId(p.id);
      if (id) st.native = nativeKey('codex', id);
      st.projectId = this.projectFor?.(p.cwd);
      st.model = modelId(p.model);
      if ((source && 'subagent' in source) || p.thread_source === 'subagent') st.noTurns = true;
      return;
    }
    if (rec.type === 'turn_context') {
      if (p.cwd) st.projectId = this.projectFor?.(p.cwd);
      st.model = modelId(p.model);
      if (usageId(p.turn_id)) st.turn = stampId(p.turn_id as string);
      return;
    }
    const day = dayAt(rec.timestamp, mtime);
    if (rec.type === 'token_usage_record') {
      st.mode = 'records';
      const u = obj(p.usage), rid = usageId(p.response_id)?.slice(0, 120);
      if (!u || day < cutoffDay) return;
      const response = rid && stampId(rid), prior = response ? this.responseSamples.get(response) : undefined;
      const counts = codexCounts(codexRaw(u));
      if (prior) { this.correct(prior.file, prior.sample, counts); return; }
      if (usageId(p.turn_id)) st.turn = stampId(p.turn_id as string);
      st.model = modelId(p.model) ?? modelId(p.model_slug) ?? st.model;
      this.add(st, day, counts, 1, rec.timestamp, 0, response);
      this.seen('codex', keyNames(u, 'token_usage_record.usage'), rec.timestamp);
      return;
    }
    if (rec.type !== 'event_msg') return;
    if (p.type === 'token_count') {
      // a file with per-response records counts those (each token_count repeats its record)
      if (st.mode === 'records') return;
      const info = obj(p.info), total = obj(info?.total_token_usage);
      if (!info || !total) return;
      st.mode = 'counts';
      const now = codexRaw(total), last = obj(info.last_token_usage), was = st.base;
      let delta: TokenCounts;
      if (!was || (now.total ?? 0) < (was.total ?? 0)) delta = last ? codexRaw(last) : now; // the file's first report, or a total that started again: its newest response
      else if ((now.total ?? 0) > (was.total ?? 0)) { delta = {}; for (const f of COUNT_FIELDS) if (now[f] !== undefined) delta[f] = Math.max(0, now[f]! - (was[f] ?? 0)); }
      else return; // the same total again: nothing new
      st.base = now;
      if (day < cutoffDay) return;
      // A copied older rollout has no response ids, but repeats the same timestamp and cumulative reading.
      if (typeof rec.timestamp === 'string' && Number.isFinite(Date.parse(rec.timestamp)) &&
          !this.claim('b.' + stampId(JSON.stringify([st.native, rec.timestamp, now])), day)) return;
      this.add(st, day, codexCounts(delta), 1, rec.timestamp);
      this.seen('codex', keyNames(info, 'token_count.info'), rec.timestamp);
      return;
    }
    if (p.type === 'task_started' || p.type === 'user_message') {
      const mark = p.type === 'task_started' ? 'task' : 'user';
      st.mark ??= mark;
      if (st.mark !== mark) return; // a user_message echo must not wipe the preceding turn_context
      const turn = usageId(p.turn_id) ? stampId(p.turn_id as string) : undefined;
      st.model = modelId(p.model) ?? (turn && turn === st.turn ? st.model : undefined);
      st.turn = turn;
      if (!st.noTurns && day >= cutoffDay) this.prompt(st, day, rec.timestamp, turn);
    }
  }

  private prune(cutoffDay: string): boolean {
    let changed = false;
    const drop = (days: Record<string, TokenDayRuntime>) => { for (const d of Object.keys(days)) if (d < cutoffDay) { delete days[d]; changed = true; } };
    for (const st of Object.values(this.data.files)) {
      drop(st.days);
      if (st.prior) drop(st.prior.days);
      if (st.samples?.some(s => s.day < cutoffDay)) {
        st.samples = st.samples.filter(s => s.day >= cutoffDay);
        changed = true;
      }
    }
    for (const days of Object.values(this.data.retired)) if (days) drop(days);
    // Replies carry their own hashed keys in the samples. Prompts and cumulative
    // records without response ids use a separate fence for the same 90 days.
    for (const key in this.data.responses) if (this.data.responses[key]!.slice(0, 10) < cutoffDay) {
      delete this.data.responses[key];
      changed = true;
    }
    return changed;
  }

  // ------------------------------------------------------------------ what the report reads

  *observations(): IterableIterator<NativeFile> {
    for (const st of Object.values(this.data.files)) {
      if (st.prior || !st.samples?.length || !st.native) continue;
      yield { runtime: st.runtime, native: st.native, worker: !!(st.noTurns || st.sub), samples: st.samples };
    }
  }

  incomplete() {
    return this.unavailable || !!this.pending?.files || Object.values(this.data.files).some(s => s.tail !== undefined || s.prior);
  }

  /** The counts of each day from `from` to `to`, by runtime. */
  days(from: string, to: string): Map<string, Partial<Record<SessionRuntime, TokenDayRuntime>>> {
    const out = new Map<string, Partial<Record<SessionRuntime, TokenDayRuntime>>>();
    const put = (r: SessionRuntime, day: string, b: TokenDayRuntime) => {
      if (day < from || day > to) return;
      const runtimes = out.get(day) ?? {};
      merge((runtimes[r] ??= { turns: 0, counted: 0 }), b);
      out.set(day, runtimes);
    };
    for (const st of Object.values(this.data.files)) for (const [day, b] of Object.entries(st.prior?.days ?? st.days)) put(st.runtime, day, b);
    for (const r of SESSION_RUNTIMES) for (const [day, b] of Object.entries(this.data.retired[r] ?? {})) put(r, day, b);
    return out;
  }

  names(): Partial<Record<SessionRuntime, { seenAt: string; keys: string[] }>> {
    return this.data.names;
  }

  /** Where the runtime's counts come from: the oldest day held, and what is still to be read while there is a backlog. */
  source(runtime: SessionRuntime): TokenSource {
    let since: string | undefined;
    const look = (days: Record<string, TokenDayRuntime> | undefined) => { for (const d of Object.keys(days ?? {})) if (!since || d < since) since = d; };
    for (const st of Object.values(this.data.files)) if (st.runtime === runtime) look(st.prior?.days ?? st.days);
    look(this.data.retired[runtime]);
    // Also surface an unfinished replay when upgrading an already indexed store.
    const backlog = this.byRuntime[runtime] ?? (!this.pending && !this.data.readAt ? { files: 0, bytes: 0 } : undefined);
    return { kind: 'sessions', ...(since ? { since } : {}), ...(backlog ? { reading: { files: backlog.files, bytes: backlog.bytes } } : {}) };
  }
}

/** A short hash of a file's first bytes. */
async function headOf(handle: fs.promises.FileHandle): Promise<string> {
  const buf = Buffer.alloc(HEAD_BYTES);
  const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
  return crypto.createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex').slice(0, 16);
}
