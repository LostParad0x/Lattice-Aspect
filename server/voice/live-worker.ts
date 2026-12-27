import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { coded } from '../lib/http.js';
import type { EndResult, JobSnapshot } from '../agents/managed/runtime-job.js';

/**
 * The voice worker (2026-11-02; docs/voice/README.md): one child per call running Synero's Hermes Live Voice headless
 * session interface (vendor/hermes-live-voice/dashboard/headless_stdio.py, interface v1) on Hermes's own Python. The
 * worker owns one fenced `codex app-server` that negotiates the GPT-Live call on the Codex CLI's own ChatGPT sign-in;
 * Agentic OS never sees a token. Audio stays on the page's WebRTC peer; this only starts, interrupts and stops the session.
 *
 * Ownership: the child gets an explicit environment (no API keys) and is attached to a Windows job object before any
 * request is written, so the app-server it starts is a member too. Ending a worker asks it to shut down, then ends the
 * job's exact members only (rule 5). A refused sign-in (hermes-live-voice#28: a running app-server keeps a revoked
 * token) ends the worker and retries once with a fresh one; there is never a fallback to an API key.
 */
export const WORKER_INTERFACE = 1;
export const LIVE_MODEL = 'gpt-live-1-codex';

export interface WorkerPaths {
  python: string;
  script: string;
  codex: string;
  hermesHome?: string;
  /** Interpreter flags before the script. -I keeps user site-packages and PYTHON* variables out (so UTF-8 mode is -X); -B
   * writes no cache files beside the script, which in an installed copy is the program's own folder. */
  args?: string[];
}

export const PYTHON_ARGS = ['-I', '-B', '-X', 'utf8', '-u'];

export interface WorkerJobs {
  own(key: string, pid: number, executable: string): Promise<unknown>;
  members(key: string): Promise<JobSnapshot>;
  end(key: string | undefined, member: { pid: number; createdAt: string; executable: string }, requireHelper: boolean): Promise<EndResult>;
  detach(key: string): void;
}

export interface LiveSession { answer: string; threadId: string; realtimeSessionId?: string }

/** What the hidden Codex thread did, as counts (patch 0011): items it started by type, refused requests, MCP notices. */
export interface WorkerAudit { items: Record<string, number>; declined: number; mcp: Record<string, number> }

/** Item types that are conversation, not tool use. Anything else the hidden thread starts counts as a tool call. */
const TALK_ITEMS = new Set(['userMessage', 'agentMessage', 'reasoning', 'contextCompaction']);

export function auditSummary(a: WorkerAudit): { tools: number; text: string } {
  const tools = Object.entries(a.items).filter(([k]) => !TALK_ITEMS.has(k)).reduce((n, [, v]) => n + v, 0);
  const mcp = Object.values(a.mcp).reduce((n, v) => n + v, 0);
  return { tools, text: `Hidden voice thread: ${tools} tool call${tools === 1 ? '' : 's'}, ${a.declined} refused request${a.declined === 1 ? '' : 's'}, ${mcp} MCP notice${mcp === 1 ? '' : 's'}.` };
}

function readAudit(v: unknown): WorkerAudit | undefined {
  const a = (v as { audit?: unknown } | undefined)?.audit as Partial<WorkerAudit> | undefined;
  if (!a || typeof a !== 'object') return undefined;
  const counts = (x: unknown) => Object.fromEntries(Object.entries(x && typeof x === 'object' ? x : {}).filter(([, n]) => Number.isInteger(n) && (n as number) >= 0).slice(0, 40)) as Record<string, number>;
  return { items: counts(a.items), declined: Number.isInteger(a.declined) ? a.declined as number : 0, mcp: counts(a.mcp) };
}

export type WorkerErrorCode = 'auth' | 'quota' | 'isolation' | 'codex_missing' | 'codex_stopped' | 'timeout' | 'protocol' | 'backend' | 'worker';

export class WorkerError extends Error {
  constructor(message: string, readonly category: WorkerErrorCode) { super(message); }
}

const SAY: Record<WorkerErrorCode, string> = {
  auth: 'The Codex sign-in was refused. Sign in to Codex again (codex login, with ChatGPT), then start the call.',
  quota: "Your ChatGPT plan's voice allowance is used up for now. Try again after it resets.",
  isolation: 'The voice session was refused because a Codex MCP server could not be confirmed switched off.',
  codex_missing: 'The Codex CLI was not found, so the voice cannot start.',
  codex_stopped: 'Codex closed instead of answering. This Codex version may not accept the way Lattice Aspect starts it.',
  timeout: 'Codex did not set up the voice session in time.',
  protocol: 'The voice worker refused the request.',
  backend: 'Codex could not start the voice session.',
  worker: 'The voice worker stopped unexpectedly.',
};

type Spawn = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd: string; windowsHide: boolean; stdio: ['pipe', 'pipe', 'pipe'] }) => ChildProcessWithoutNullStreams;

export interface WorkerOptions {
  jobs?: WorkerJobs;
  spawn?: Spawn;
  /** Base environment the child's environment is built from (tests); defaults to this process's. */
  env?: NodeJS.ProcessEnv;
  /** Added as given after the allow-list (tests' stand-in settings); never used for keys. */
  extraEnv?: Record<string, string>;
  startMs?: number;
  requestMs?: number;
  exitMs?: number;
}

/** Only what Python, Codex and Hermes need to find their homes; never a key. */
const PASS = ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'PATH', 'Path', 'PATHEXT', 'COMSPEC', 'CODEX_HOME'];

export function workerEnv(base: NodeJS.ProcessEnv, paths: WorkerPaths): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASS) if (base[k]) env[k] = base[k];
  env.TALK_CODEX_BINARY = paths.codex;
  env.TALK_DESKTOP_HEADLESS_CLIENT_ONLY = '1';
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONDONTWRITEBYTECODE = '1';
  if (paths.hermesHome) env.HERMES_HOME = paths.hermesHome;
  return env;
}

/**
 * Where the worker's pieces are on this PC. Hermes's Python and home come from its standard Windows install, Codex from
 * the native codex.exe inside the npm package the `codex` command on PATH belongs to (not the .cmd shim); each can be
 * overridden. Missing pieces are reported in plain words (`missing`), with where it looked in `details`; never guessed.
 */
export function locateWorker(appRoot: string, env: NodeJS.ProcessEnv = process.env): { paths?: WorkerPaths; missing: string[]; details: string[]; hermes: boolean } {
  const missing: string[] = [], details: string[] = [];
  const hermesHome = env.HERMES_HOME || (env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'hermes') : undefined);
  const python = env.AGENTIC_OS_VOICE_PYTHON || (hermesHome ? path.join(hermesHome, 'hermes-agent', 'venv', 'Scripts', 'python.exe') : '');
  const script = path.join(appRoot, 'vendor', 'hermes-live-voice', 'dashboard', 'headless_stdio.py');
  const codex = env.AGENTIC_OS_VOICE_CODEX || nativeCodex(env) || '';
  const hermes = !!python && fs.existsSync(python);
  const lacks = (plain: string, exact: string) => { missing.push(plain); details.push(exact); };
  if (!hermes) lacks('Voice needs Hermes Agent. Install it, then check again.', `Hermes Agent’s Python was not found${python ? ` at ${python}` : ''}. AGENTIC_OS_VOICE_PYTHON can name another python.exe.`);
  if (!fs.existsSync(script)) lacks('Part of voice is missing from this copy of Lattice Aspect. Install Lattice Aspect again.', `The Hermes Live Voice worker was not found at ${script}.`);
  if (!codex || !fs.existsSync(codex)) lacks('Voice needs Codex. Install it, then check again.', `codex.exe was not found${codex ? ` at ${codex}` : ' through the codex command on PATH'}. AGENTIC_OS_VOICE_CODEX can name another one.`);
  return { ...(missing.length ? {} : { paths: { python, script, codex, ...(hermesHome ? { hermesHome } : {}) } }), missing, details, hermes };
}

function nativeCodex(env: NodeJS.ProcessEnv): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (!fs.existsSync(path.join(dir, 'codex.cmd')) && !fs.existsSync(path.join(dir, 'codex'))) continue;
    const exe = path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
    if (fs.existsSync(exe)) return exe;
    const direct = path.join(dir, 'codex.exe');
    if (fs.existsSync(direct)) return direct;
  }
  return undefined;
}

let workerSeq = 0;

export class LiveVoiceWorker {
  readonly kind = 'live-voice' as const;
  /** The worker's identity as the job broker saw it (for recovery after a crash), when ownership is job-backed. */
  identity?: { pid: number; createdAt: string; executable: string };
  private child?: ChildProcessWithoutNullStreams;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly key = `voice-${process.pid}-${(workerSeq += 1)}`;
  private exited?: Promise<void>;
  private threadId?: string;
  /** The hidden thread's counts, read just before the worker is shut down. */
  audit?: WorkerAudit;
  /** The worker ended without being asked (the call cannot continue). */
  onExit?: () => void;
  stopping = false;

  constructor(private readonly paths: WorkerPaths, private readonly opts: WorkerOptions = {}) {}

  get alive(): boolean { return !!this.child && this.child.exitCode === null && !this.child.killed; }
  get pid(): number | undefined { return this.child?.pid; }

  /** Start a session for this offer. A refused sign-in recycles the worker once; anything else fails at once. */
  async start(input: { offer: string; voice: string; language?: 'en' | 'es' | 'de'; instructions?: string }): Promise<LiveSession> {
    try {
      return await this.startOnce(input);
    } catch (err) {
      if (!(err instanceof WorkerError) || err.category !== 'auth') throw err;
      await this.stop();
      this.stopping = false;
      return this.startOnce(input);
    }
  }

  private async startOnce(input: { offer: string; voice: string; language?: 'en' | 'es' | 'de'; instructions?: string }): Promise<LiveSession> {
    await this.spawn();
    const status = await this.request('plugin/status', {}) as { interfaceVersion?: unknown; ok?: unknown; model?: unknown; handoff?: unknown };
    if (status?.interfaceVersion !== WORKER_INTERFACE || status.ok !== true || status.handoff !== 'client') throw new WorkerError('The voice worker is not the expected version.', 'protocol');
    const model = typeof status.model === 'string' ? status.model : LIVE_MODEL;
    const result = await this.request('plugin/realtime/start', { model, offer: input.offer, voice: input.voice, language: input.language ?? 'en', ...(input.instructions ? { instructions: input.instructions.slice(0, 16000) } : {}) }, this.opts.startMs ?? 60_000) as Partial<LiveSession> & { version?: unknown; handoff?: unknown };
    if (typeof result?.answer !== 'string' || typeof result.threadId !== 'string' || result.version !== 'v3' || result.handoff !== 'client') throw new WorkerError('The voice worker returned an incomplete session.', 'protocol');
    this.threadId = result.threadId;
    return { answer: result.answer, threadId: result.threadId, ...(typeof result.realtimeSessionId === 'string' ? { realtimeSessionId: result.realtimeSessionId } : {}) };
  }

  /**
   * The interpreter (patch 0012): one text turn on the worker's own fenced Codex thread that reads what the owner said
   * and answers as the instructions ask. On the subscription. The worker makes the thread on the first call; the
   * patch's `prepare` (a "Reply with: ready" turn made ahead of the first request) is no longer asked for (2026-11-13:
   * it cost a model call at every call start, needed or not).
   */
  async interpret(text: string, instructions: string, opts: { model?: string; effort?: 'minimal' | 'low' | 'medium' } = {}): Promise<{ text: string; ms: number }> {
    if (!this.alive) throw new WorkerError('The voice worker is not running.', 'worker');
    const r = await this.request('plugin/interpret', { text: text || 'ready', instructions: instructions.slice(0, 16000), ...(opts.model ? { model: opts.model } : {}), effort: opts.effort ?? 'low' }, 30_000) as { text?: unknown; ms?: unknown };
    return { text: typeof r?.text === 'string' ? r.text.slice(0, 4000) : '', ms: typeof r?.ms === 'number' ? r.ms : 0 };
  }

  /** Cut the model's current spoken turn. Never cancels delegated work (that is Agentic OS's, not the model's). */
  async interrupt(turnId: string): Promise<boolean> {
    if (!this.threadId || !this.alive) return false;
    try {
      await this.request('plugin/realtime/interrupt', { threadId: this.threadId, turnId }, 8000);
      return true;
    } catch {
      return false;
    }
  }

  /** Stop the session and the worker; then end whatever of its job is still running. Safe to call repeatedly. */
  async stop(): Promise<void> {
    if (this.stopping) { await this.exited; return; }
    this.stopping = true;
    const child = this.child;
    if (child && this.alive) {
      try { this.audit = readAudit(await this.request('plugin/status', {}, 3000)) ?? this.audit; } catch { /* no counts */ }
      try { await this.request('plugin/shutdown', {}, 8000); } catch { /* ended below */ }
      try { child.stdin.end(); } catch { /* already closed */ }
      await Promise.race([this.exited, new Promise((r) => setTimeout(r, this.opts.exitMs ?? 5000))]);
    }
    await this.endJob();
    this.threadId = undefined;
  }

  private async endJob(): Promise<void> {
    const jobs = this.opts.jobs;
    if (!jobs) {
      if (this.alive) this.child?.kill();
      return;
    }
    try {
      const snap = await jobs.members(this.key);
      for (const m of snap.members) if (m.executable) await jobs.end(this.key, { pid: m.pid, createdAt: m.createdAt, executable: m.executable }, false);
    } finally {
      if (this.alive) this.child?.kill();
      jobs.detach(this.key);
    }
  }

  private async spawn(): Promise<void> {
    if (this.alive) return;
    this.stopping = false;
    const run = this.opts.spawn ?? (spawn as unknown as Spawn);
    const child = run(this.paths.python, [...(this.paths.args ?? PYTHON_ARGS), this.paths.script], { env: { ...workerEnv(this.opts.env ?? process.env, this.paths), ...this.opts.extraEnv }, cwd: path.dirname(this.paths.script), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.buffer = '';
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.read(chunk));
    this.exited = new Promise<void>((resolve) => child.once('exit', () => {
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new WorkerError(SAY.worker, 'worker')); }
      this.pending.clear();
      resolve();
      if (!this.stopping) this.onExit?.();
    }));
    child.once('error', () => undefined);
    // ownership before the first request: the app-server it starts joins the same job
    if (this.opts.jobs && child.pid) {
      const id = await this.opts.jobs.own(this.key, child.pid, this.paths.python) as { pid?: unknown; createdAt?: unknown; executable?: unknown } | undefined;
      if (id && typeof id.pid === 'number' && typeof id.createdAt === 'string' && typeof id.executable === 'string') this.identity = { pid: id.pid, createdAt: id.createdAt, executable: id.executable };
    }
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > 4 * 1024 * 1024) { this.buffer = ''; this.child?.kill(); return; }
    for (let end; (end = this.buffer.indexOf('\n')) >= 0;) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (!line) continue;
      let msg: { id?: unknown; result?: unknown; error?: { message?: unknown; code?: unknown } };
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
      if (!waiter) continue;
      this.pending.delete(msg.id as number);
      clearTimeout(waiter.timer);
      if (msg.error) {
        const code = (['auth', 'quota', 'isolation', 'codex_missing', 'codex_stopped', 'timeout', 'protocol', 'backend'] as const).find((c) => c === msg.error?.code) ?? 'backend';
        waiter.reject(new WorkerError(SAY[code], code));
      } else waiter.resolve(msg.result);
    }
  }

  private request(method: string, params: Record<string, unknown>, ms = this.opts.requestMs ?? 15_000): Promise<unknown> {
    const child = this.child;
    if (!child || !this.alive) return Promise.reject(new WorkerError(SAY.worker, 'worker'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new WorkerError(SAY.timeout, 'timeout')); }, ms);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (err) => {
        if (err) { clearTimeout(timer); this.pending.delete(id); reject(new WorkerError(SAY.worker, 'worker')); }
      });
    });
  }
}

/** A worker failure as the call reports it: always one of the fixed messages above. */
export function workerFailure(err: unknown): Error {
  if (err instanceof WorkerError) return coded(err.message, err.category === 'quota' ? 'RATE_LIMITED' : err.category === 'auth' ? 'FORBIDDEN' : 'UNAVAILABLE');
  return coded(SAY.backend, 'UNAVAILABLE');
}
