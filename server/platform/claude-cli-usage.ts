import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderUsage } from '../../shared/orchestration.js';
import { spawnArgs, type ResolvedBinary } from '../providers/common.js';
import { assertProcessScopeOpen, trackProcess } from '../lib/process-scope.js';
import { runtimeEnvironment } from '../agents/managed/runtime-environment.js';
import { supportedManagedPath } from '../agents/managed/path-policy.js';
import { parseClaudeUsage } from './signin/readers.js';
import type { ToolAskOutcome, ToolUsageAsk } from './signin/scheduler.js';

/**
 * Claude's usage figure asked of the installed Claude CLI itself (the owner, 2026-11-19, to "Build the reading
 * that asks the Claude CLI itself, so a lapsed sign-in can't blank it"; docs/DECISIONS.md). On 2026-11-19 Claude's usage
 * card went blank because the CLI's sign-in had lapsed: the app's own reading (platform/signin/) reads the sign-in the CLI
 * keeps and never renews it, by the owner's rule. Asked this way, the CLI uses its own sign-in and renews it itself, and
 * the app reads no credential at all. This file reads none: it sits beside platform/signin/, the only code allowed to.
 *
 * What was proven on the owner's PC (Claude Code 2.1.329, one capped probe, 2026-11-19): started with the launch below in
 * an empty folder and given two control requests on stdin and no user message, the CLI answered both in 3.2 s as
 * `control_response` lines and wrote no assistant, user or result message (session cost 0, API time 0): no model turn. A
 * cleaned copy of its answer is the tests' fixture (server/__tests__/fixtures/claude-get-usage.sample.json). Its signed-out
 * answer and an older CLI's have not been seen: an error answer, no answer, `rate_limits_available: false` and a process
 * that ends early are each "no reading from the CLI", with the CLI's own words kept, and the scheduler then reads the
 * sign-in exactly as before (scheduler.ts, asks).
 *
 * Enforced here, each with a test (server/__tests__/claude-cli-usage.test.ts):
 * - The CLI is the one the app runs everywhere (ProviderRegistry.resolve('claude'): providers.claudeBinary or `claude` on
 *   PATH, an npm launcher unwrapped to its entry; no version pin). A command wrapper alone, which cannot be owned and ended,
 *   is not started.
 * - Its environment is explicit: the platform allow-list (runtimeEnvironment), CLAUDE_CONFIG_DIR when the service has a
 *   plain local one (so the CLI finds its own sign-in where the owner keeps it), and the two switches the probe ran with
 *   (no claude.ai MCP servers, no IDE connection). No key, token, proxy or provider route.
 * - It runs in a new, empty folder of the app's own under the system's temporary folder, removed once it has gone.
 * - No session file, no hooks, no MCP server and no tool: --no-session-persistence, --settings {"disableAllHooks":true},
 *   --strict-mcp-config with none named, --tools "".
 * - One process at a time; a hard timer ends it after 15 s by its own handle (its PID), never by name. Its stdin is closed
 *   once the answer has come, and it is ended by its handle if it has not left a few seconds later.
 * - Only the two control requests are ever written to it; never a user message.
 * - Usage parity (docs/DECISIONS.md, "A turn through Agentic OS never costs more usage than the same turn in the CLI"):
 *   should an assistant, user, result or stream_event message ever appear, which would mean a model turn, it is ended at
 *   once, why is recorded, and the CLI is not asked again for the rest of this service's life.
 * - Nothing of the initialize answer (its account, an email among it) is kept; the CLI's words in a failure are bounded,
 *   with anything that looks like an email removed.
 */

/** The launch the probe ran (2026-11-19). The empty last value is --tools "": no tool at all. */
export const CLAUDE_CLI_USAGE_ARGS: readonly string[] = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}', '--no-session-persistence', '--tools', ''];
/** The two lines written to its stdin, as the probe wrote them; nothing else is ever written. */
export const CLAUDE_CLI_USAGE_REQUESTS: readonly object[] = [
  { type: 'control_request', request_id: 'i1', request: { subtype: 'initialize' } },
  { type: 'control_request', request_id: 'u1', request: { subtype: 'get_usage', skip_behaviors: true } },
];
const USAGE_REQUEST_ID = 'u1';
/** The switches the probe ran with, besides the allow-list: no claude.ai MCP servers, no IDE connection. */
const CLAUDE_CLI_SWITCHES: Readonly<Record<string, string>> = { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_AUTO_CONNECT_IDE: '0' };
/** Messages that would mean a model turn: any of them ends the process and stops the asking. */
const SPENDING = new Set(['assistant', 'user', 'result', 'stream_event']);
export const CLAUDE_CLI_KILL_MS = 15_000;
/** After the answer, how long it has to leave by itself once its stdin is closed. */
const CLAUDE_CLI_LEAVE_MS = 3_000;
/** After it was ended, how long its exit is waited for before the ask answers anyway (the process scope still holds it). */
const CLAUDE_CLI_EXIT_WAIT_MS = 5_000;
const MAX_OUTPUT_CHARS = 1024 * 1024;
const MAX_LINE_CHARS = 512 * 1024;
export const CLAUDE_CLI_SOURCE = 'the Claude CLI\'s own usage report on this PC (asked with no message)';
const SCOPE = 'the Claude account signed in to Claude Code on this PC';
const NAME = 'the Claude CLI';

/**
 * Why the CLI is no longer asked, once it ever wrote a message that means a model turn: kept for the rest of this
 * service's life (module scope, so a second context in the same process does not ask either).
 */
let stopped: { reason: string; at: string } | undefined;
export const claudeCliUsageStopped = (): { reason: string; at: string } | undefined => stopped;
/** For tests only: forget the stop. */
export function forgetClaudeCliUsageStop(): void { stopped = undefined; }

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const plainWord = (v: unknown): string | undefined => (typeof v === 'string' && /^[A-Za-z0-9 _.-]{1,40}$/.test(v.trim()) ? v.trim() : undefined);

/** The CLI's own words, as they may be shown: one line, no control characters, no email, at most 240 characters. */
export function cliWords(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : JSON.stringify(raw) ?? '';
  const one = text.replace(/\p{Cc}+/gu, ' ').replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g, '[email]').replace(/\s+/g, ' ').trim();
  return one.length > 240 ? `${one.slice(0, 239)}…` : one;
}

/** Words that say the CLI does not know the request (or an option of the launch): an older CLI. */
const UNKNOWN = /\b(?:unknown|unsupported|unrecogni[sz]ed|invalid)\b[^.\n]{0,40}\b(?:subtype|request|control|option|argument)\b|\bget_usage\b[^.\n]{0,40}\b(?:not|unknown|unsupported)\b|\bnot (?:supported|implemented)\b/i;

/** The get_usage answer turned into Claude's usage reading: the same windows, names and kinds as the sign-in reading. */
export function claudeCliReading(response: unknown, observedAt: string): ToolAskOutcome {
  const r = obj(response);
  if (!r) return { ok: false, kind: 'no-reading', reason: 'The Claude CLI answered the usage request with something this app does not read.' };
  if (r.subtype === 'error') {
    const words = cliWords(r.error);
    if (UNKNOWN.test(words)) return { ok: false, kind: 'unknown-request', reason: `The Claude CLI does not know the usage request${words ? ` (its words: "${words}")` : ''}.` };
    return { ok: false, kind: 'no-reading', reason: `The Claude CLI answered the usage request with an error${words ? ` (its words: "${words}")` : ''}.` };
  }
  const body = obj(r.response);
  if (r.subtype !== 'success' || !body) return { ok: false, kind: 'no-reading', reason: 'The Claude CLI answered the usage request in a shape this app does not read.' };
  if (body.rate_limits_available === false) return { ok: false, kind: 'no-reading', reason: 'The Claude CLI says no usage limits are available for the account it is signed in with (rate_limits_available is false).' };
  // the same parser as the sign-in reading's: the same fixed keys and limits[], so every window keeps its name and its history
  const parsed = parseClaudeUsage(body.rate_limits);
  if (!parsed.ok) return { ok: false, kind: 'no-reading', reason: 'The Claude CLI\'s usage answer held no usage window this app recognises.' };
  const plan = plainWord(body.subscription_type);
  const notes = [...parsed.notes, ...(plan ? [`Plan reported by Claude Code: ${plan}.`] : [])];
  const usage: ProviderUsage = { provider: 'claude', state: 'observed', source: CLAUDE_CLI_SOURCE, observedAt, scope: SCOPE, windows: parsed.windows.map((w) => ({ ...w, observedAt, source: CLAUDE_CLI_SOURCE })), ...(parsed.credits ? { credits: parsed.credits } : {}), notes };
  return { ok: true, usage };
}

/** The child's environment: the platform allow-list, CLAUDE_CONFIG_DIR when it is a plain local folder, the two switches. */
export function claudeCliEnvironment(source: NodeJS.ProcessEnv, executable?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...runtimeEnvironment(source), ...CLAUDE_CLI_SWITCHES };
  const config = source.CLAUDE_CONFIG_DIR?.trim();
  if (config && path.isAbsolute(config) && supportedManagedPath(config, true)) env.CLAUDE_CONFIG_DIR = config;
  // an npm entry run by the desktop app's own executable needs its Node mode (claude-preflight.ts, claudeAskEnvironment)
  if (process.versions.electron && executable === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

export interface ClaudeCliUsageOptions {
  /** The installed Claude Code, found as the app finds it everywhere (ProviderRegistry.resolve('claude')). */
  find: () => ResolvedBinary | undefined;
  /** Whether a managed Claude turn of the app's is starting (ManagedSessions.work()): the ask then waits (scheduler.ts). */
  busy?: () => boolean;
  /** The environment the child's allow-list is taken from; this process's when left out. */
  env?: NodeJS.ProcessEnv;
  /** Where each ask's new empty folder is made; <temp>/agentic-os-claude-usage when left out. */
  workRoot?: string;
  /** The hard timer (15 s). */
  killMs?: number;
  now?: () => number;
}

/** The reader the real service hands the scheduler (app.ts) as Claude's ask. */
export class ClaudeCliUsage implements ToolUsageAsk {
  readonly name = NAME;
  private running?: Promise<ToolAskOutcome>;
  /** How many processes were started, for tests. */
  started = 0;
  /** The newest started process's PID, for tests. */
  lastPid?: number;

  constructor(private readonly opts: ClaudeCliUsageOptions) {}

  held(): boolean {
    try { return !!this.opts.busy?.(); } catch { return false; }
  }

  /** One ask; a second while one runs gets the same answer, so only one process is ever running. */
  ask(): Promise<ToolAskOutcome> {
    if (this.running) return this.running;
    const run = this.once().catch((error: Error): ToolAskOutcome => ({ ok: false, kind: 'no-reading', reason: `The Claude CLI could not be asked: ${cliWords(error?.message ?? error)}` }));
    this.running = run.finally(() => { this.running = undefined; });
    return this.running;
  }

  private async once(): Promise<ToolAskOutcome> {
    if (stopped) return { ok: false, kind: 'stopped', reason: stopped.reason };
    let bin: ResolvedBinary | undefined;
    try { bin = this.opts.find(); } catch { bin = undefined; }
    if (!bin) return { ok: false, kind: 'missing', reason: 'Claude Code (claude) was not found on this PC, so the Claude CLI was not asked.' };
    if (bin.unavailableReason) return { ok: false, kind: 'missing', reason: `The Claude CLI was not asked: ${cliWords(bin.unavailableReason)}` };
    if (bin.needsShell) return { ok: false, kind: 'missing', reason: 'Only a command wrapper (.cmd or .bat) for Claude Code was found, which this app cannot own and end, so the Claude CLI was not asked. Point providers.claudeBinary at claude.exe or its npm entry.' };
    const root = this.opts.workRoot ?? path.join(os.tmpdir(), 'agentic-os-claude-usage');
    fs.mkdirSync(root, { recursive: true });
    const work = fs.mkdtempSync(path.join(root, 'ask-'));
    try {
      return await this.run(bin, work);
    } finally {
      // the folder goes once the process has gone (one still in use, which a process that would not end can cause, stays
      // where it is under the temporary folder, empty or nearly so)
      try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* still in use */ }
    }
  }

  private run(bin: ResolvedBinary, work: string): Promise<ToolAskOutcome> {
    return new Promise((resolve) => {
      assertProcessScopeOpen();
      const spec = spawnArgs(bin, [...CLAUDE_CLI_USAGE_ARGS]);
      if (spec.shell) { resolve({ ok: false, kind: 'missing', reason: 'Only a command wrapper for Claude Code was found, so the Claude CLI was not asked.' }); return; }
      const killMs = this.opts.killMs ?? CLAUDE_CLI_KILL_MS;
      const child = spawn(spec.file, spec.argv, { cwd: work, env: claudeCliEnvironment(this.opts.env ?? process.env, spec.file), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
      this.started++;
      this.lastPid = child.pid;
      /** Ends it by its own handle (its PID), never by name; only while it has not exited. */
      const end = () => { try { if (child.exitCode === null && child.signalCode === null) child.kill(); } catch { /* already gone */ } };
      trackProcess(child, end);
      let outcome: ToolAskOutcome | undefined;
      let answered = false, done = false, chars = 0, buf = '', stderr = '';
      let leave: NodeJS.Timeout | undefined, exitWait: NodeJS.Timeout | undefined;
      const answer = () => {
        if (done) return;
        done = true;
        clearTimeout(timer); clearTimeout(leave); clearTimeout(exitWait);
        resolve(outcome ?? { ok: false, kind: 'no-reading', reason: 'The Claude CLI gave no usage answer.' });
      };
      const spent = () => !!outcome && !outcome.ok && outcome.kind === 'stopped';
      /** Ended by the app: by its handle now, and the ask answers once it has exited (or a few seconds later regardless).
       * A stop for a model turn is never replaced by a later reason. */
      const kill = (o: ToolAskOutcome) => {
        if (!spent()) outcome = o;
        end();
        exitWait ??= setTimeout(answer, CLAUDE_CLI_EXIT_WAIT_MS);
      };
      // the hard timer: a CLI that has not answered by then is ended by its handle
      const timer = setTimeout(() => { if (!answered) kill({ ok: false, kind: 'no-reading', reason: `The Claude CLI gave no usage answer within ${Math.round(killMs / 100) / 10} seconds, so it was ended.` }); }, killMs);
      const line = (text: string) => {
        if (!text.trim()) return;
        let m: Record<string, unknown> | undefined;
        try { m = obj(JSON.parse(text)); } catch { return; /* a line that is not JSON (a warning) is not read */ }
        if (!m) return;
        if (typeof m.type === 'string' && SPENDING.has(m.type)) {
          // usage parity: a model turn is never allowed to run for this reading, whatever came before
          const reason = `The Claude CLI wrote a "${m.type}" message, which means a model turn, although no message was sent to it. It was ended at once, and Lattice Aspect does not ask the Claude CLI for usage again until Lattice Aspect restarts.`;
          stopped ??= { reason, at: new Date((this.opts.now ?? Date.now)()).toISOString() };
          if (!spent()) console.warn(`[agentic-os] usage: ${reason}`);
          kill({ ok: false, kind: 'stopped', reason });
          return;
        }
        if (answered || m.type !== 'control_response') return;
        const response = obj(m.response);
        if (response?.request_id !== USAGE_REQUEST_ID) return;
        answered = true;
        if (!spent()) outcome = claudeCliReading(response, new Date((this.opts.now ?? Date.now)()).toISOString());
        // the answer is in: its input closes, which ends it; if it has not left a few seconds later its handle ends it
        try { child.stdin.end(); } catch { /* already closed */ }
        leave = setTimeout(() => { end(); exitWait ??= setTimeout(answer, CLAUDE_CLI_EXIT_WAIT_MS); }, CLAUDE_CLI_LEAVE_MS);
      };
      child.stdin.on('error', () => undefined);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d: string) => {
        if (done) return;
        chars += d.length;
        if (chars > MAX_OUTPUT_CHARS) { kill({ ok: false, kind: 'no-reading', reason: 'The Claude CLI wrote more than a usage answer holds, so it was ended.' }); return; }
        buf += d;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) { const one = buf.slice(0, i); buf = buf.slice(i + 1); line(one); }
        if (buf.length > MAX_LINE_CHARS) { buf = ''; kill({ ok: false, kind: 'no-reading', reason: 'The Claude CLI wrote a line longer than a usage answer holds, so it was ended.' }); }
      });
      child.stderr.on('data', (d: string) => { stderr = (stderr + d).slice(-8192); });
      child.on('error', (error) => { if (!outcome) outcome = { ok: false, kind: 'no-reading', reason: `The Claude CLI could not be started: ${cliWords(error.message)}` }; answer(); });
      child.on('close', (code) => {
        if (buf.trim()) { line(buf); buf = ''; }
        if (!outcome) {
          const words = cliWords(stderr.split(/\r?\n/).filter((l) => l.trim()).slice(-3).join(' '));
          outcome = UNKNOWN.test(words)
            ? { ok: false, kind: 'unknown-request', reason: `The Claude CLI did not accept how this reading starts it (its words: "${words}").` }
            : { ok: false, kind: 'no-reading', reason: `The Claude CLI ended before it answered the usage request (exit code ${code ?? 'none'}${words ? `; its words: "${words}"` : ''}).` };
        }
        answer();
      });
      // the two control requests, and nothing after them: no user message is ever written
      child.stdin.write(CLAUDE_CLI_USAGE_REQUESTS.map((r) => `${JSON.stringify(r)}\n`).join(''));
    });
  }
}

/** The real service's reader (app.ts): the CLI the app runs everywhere, and its managed Claude turns that are starting. */
export function claudeCliUsage(providers: { resolve(provider: 'claude'): ResolvedBinary | undefined }, managed: () => { work(): ReadonlyArray<{ provider: string; phase: string }> } | undefined): ClaudeCliUsage {
  return new ClaudeCliUsage({ find: () => providers.resolve('claude'), busy: () => !!managed()?.work().some((w) => w.provider === 'claude' && w.phase === 'starting') });
}
