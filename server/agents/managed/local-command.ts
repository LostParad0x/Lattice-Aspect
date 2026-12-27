import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { coded } from '../../lib/http.js';
import { bounded, trackProcess } from '../../lib/process-scope.js';
import { jobAtExit, runtimeJobs, type RuntimeJobs } from './runtime-job.js';
import { runtimeEnvironment } from './runtime-environment.js';
import { RECORD_TEXT_MAX, recordText } from './record-text.js';
import type { RuntimeAnswer } from '../../../shared/unified.js';
import type { RuntimeSink } from './contract.js';
import { COMMAND_DEFAULT_SECONDS, COMMAND_MAX_CHARS, COMMAND_PROCESS_LIMIT, MAX_TIMER_SECONDS, STRATA_COMMAND_TOOL } from '../../../shared/strata-tools.js';

/**
 * Local · Strata's command tool (the owner, 2026-11-11; shared/strata-tools.ts has the access rules). Agentic OS runs each
 * command the model proposes, in the agent's work folder, in Windows PowerShell:
 *
 *  - What the owner approves is what runs (review M1): a command is put on an approval card only when the card shows it
 *    whole and unchanged (commandCardProblem: not longer than COMMAND_MAX_CHARS, nothing the record's rule would hide or drop,
 *    no control character but a tab or a line break, no invisible format character); otherwise it is not run and the model
 *    is told how to write it. PowerShell is given exactly that text (shellInput: base64 of its UTF-8 on stdin, no command line).
 *  - The shell is started waiting on its input, holding nothing of the command yet. It is put in a Windows job of its own
 *    (runtime-job.ts ownCommand: the Terminal panel's attach and kill-on-close, and at most COMMAND_PROCESS_LIMIT processes
 *    alive at once) and only then handed the command, so every process the command starts in the ordinary way is born in
 *    that job. A command whose job cannot be attached is not run.
 *  - A command's time limit, Stop, a cancelled turn or reaching the process limit ends its whole job at once
 *    (TerminateJobObject). A command that finished may leave something running in its job (a server it started for the next
 *    call). At the turn's normal end such a job is kept (the owner, 2026-11-20; kept-processes.ts):
 *    held, still in its job, as a named process of the conversation (the command as the model gave it) that the owner can
 *    stop, and the folder is free. Every other job of the turn, and every job of a turn that did not end normally, is ended
 *    before the turn lets go of its slot, custody and the writer lock (closeAll), as before; so is a kept job the service
 *    declines (its limit, a turn whose result is not finished). If Agentic OS itself stops, the broker's handles close and
 *    kill-on-close ends them.
 *  - What the job does not hold (review M3, said wherever the owner reads about it): a program that asks to leave the job
 *    (the job allows that, as the Terminal panel's does), and work a command hands to something outside it: a process
 *    started through WMI, the Task Scheduler, a service or COM, a file or address handed to a program already running (a
 *    browser, Explorer), an elevated process, and work inside WSL or Docker. Those keep running after the turn.
 *  - Its environment is the allowlist a Codex or Claude command gets from Agentic OS (runtime-environment.ts), no wider:
 *    none of the owner's keys, Agentic OS's or the model servers' reach it (commandEnvironment).
 *  - What comes back is the exit code and the output, its head and tail when it is long, with a note saying what was cut
 *    and how to read it (recall_result), within a bound.
 * Nothing here confines what a command does: it runs as the owner. That is why Agentic OS offers the tool only in
 * Standard Local and only in a role that writes (or to an agent set to Trusted, which has every tool in any role since
 * 2026-11-12), and why each command asks first unless the agent is Trusted.
 */

/** What one command's output shows at once (its head and tail), and what is kept for recall_result. Agentic OS's own. */
export const SHOWN_HEAD = 4_000, SHOWN_TAIL = 12_000, KEPT_HEAD = 40_000, KEPT_TAIL = 80_000;
const SHOWN = SHOWN_HEAD + SHOWN_TAIL, KEPT = KEPT_HEAD + KEPT_TAIL;
/** How long the end of the turn waits for its command jobs to be ended before it lets them go (kill-on-close then). */
const CLOSE_MS = 20_000;
/** How often a running command's job is asked whether a start was refused at the process limit. */
const LIMIT_POLL_MS = 1000;

export type CommandJobs = Pick<RuntimeJobs, 'ownCommand' | 'limitHit' | 'endJob' | 'detach'> & Partial<Pick<RuntimeJobs, 'unavailable' | 'members' | 'holdAfterExit'>>;

/**
 * A command's environment (review of 2026-11-11, fix 3): the allowlist a Trusted Codex or Claude command gets from Agentic OS
 * (runtime-environment.ts: the path, the Windows and temporary folders, the home and app-data folders, the language), no
 * wider. The owner's own provider keys, proxies and other settings do not reach it: they do not reach those runtimes'
 * commands either (Codex and Claude get a provider key only on their own API-key route, for themselves). keyNames (the model
 * servers' key variables) are taken out too, should the allowlist ever name one. Windows names are case-insensitive.
 */
export function commandEnvironment(source: NodeJS.ProcessEnv, keyNames: readonly string[] = []): NodeJS.ProcessEnv {
  const env = runtimeEnvironment(source), drop = new Set(keyNames.map(k => k.toUpperCase()));
  for (const key of Object.keys(env)) if (drop.has(key.toUpperCase())) delete env[key];
  return env;
}

/** The shell's first words: it waits for one line, the command as base64 of its UTF-8, and runs it as a script block.
 * The exit code is PowerShell's own reading of it: the exit code of the last program the command ran when that was not 0,
 * else 1 when PowerShell reported the command failed, else 0. */
const BOOT = [
  '$ErrorActionPreference = "Continue"; $ProgressPreference = "SilentlyContinue"',
  'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  '$line = [Console]::In.ReadLine()',
  'if ($null -eq $line) { exit 125 }',
  '$aosCommand = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($line.Trim()))',
  'Remove-Variable line',
  '$global:LASTEXITCODE = 0; $aosOk = $true',
  'try { & ([scriptblock]::Create($aosCommand)); $aosOk = $? } catch { Write-Error $_ -ErrorAction Continue; $aosOk = $false }',
  'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
  'if (-not $aosOk) { exit 1 }',
  'exit 0',
].join('\n');
const ENCODED_BOOT = Buffer.from(BOOT, 'utf16le').toString('base64');
/** The one line PowerShell is given: the command as base64 of its UTF-8 (BOOT decodes it back to the same text). */
export const shellInput = (command: string): string => `${Buffer.from(command, 'utf8').toString('base64')}\n`;

export const powershellPath = () => path.join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const realFile = (file: string) => { try { return fs.realpathSync.native(file); } catch { return file; } };
const n = (x: number) => x.toLocaleString('en-US');
const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
/** A character as the card's refusals name it: U+202E. */
export const codeOf = (ch: string) => `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
const code = codeOf;

/** What an approval card for a command holds (askToRun): its title, and its detail, a first line of fixed words and then
 * the command whole, exactly as PowerShell is given it. The folder is the card's scope. */
export function commandCard(x: { command: string; cwd: string; timeoutMs: number }): { title: string; head: string; detail: string } {
  const head = `${STRATA_COMMAND_TOOL}, ${x.timeoutMs ? `stopped after ${seconds(x.timeoutMs)}` : 'with no time limit'}; it runs as you, unconfined. The whole command, exactly as it runs:\n`;
  return { title: `Run a command in ${path.basename(x.cwd) || x.cwd}?`, head, detail: `${head}${x.command}` };
}

// control characters but a tab and a line break (a carriage return only as the start of \r\n), and Unicode format
// characters (bidi controls, zero-width characters, U+FEFF and the rest of category Cf) with the line and paragraph
// separators: the card would show them as nothing, or not as PowerShell reads them. The approval card's own rule, read by
// commandCardProblem and by an MCP call's card (local-mcp.ts mcpCardProblem), so the two cannot drift.
/** The index of the first control character an approval card cannot show as it is (all but a tab and a line break), or -1. */
export const controlAt = (s: string): number => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if ((c < 32 && c !== 9 && c !== 10) || (c >= 0x7f && c <= 0x9f)) return i; } return -1; };
const control = controlAt;
/** An invisible format or separator character, which an approval card shows as nothing or reorders the text around. */
export const INVISIBLE = /[\p{Cf}\u2028\u2029]/u;
/** Whether the record keeps an approval card's detail exactly as it is built (record-text.ts, what the card is kept and shown
 * as): 'long' when it is longer than the record keeps, 'changed' when the record's rule would hide part of it as a secret
 * or drop a character; undefined when the card shows the detail whole and unchanged. */
export function cardKeeps(detail: string): 'long' | 'changed' | undefined {
  if (detail.length > RECORD_TEXT_MAX) return 'long';
  return recordText(detail) !== detail ? 'changed' : undefined;
}
// half of a surrogate pair standing alone: UTF-8 cannot carry it, so PowerShell would be given U+FFFD in its place
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** Why a command cannot be run at all (undefined: it can), in every approval mode: too long for its card and its record to
 * hold whole, or text that would reach PowerShell changed (a lone surrogate becomes U+FFFD in UTF-8). Said to the model. */
export function commandProblem(command: string): string | undefined {
  if (command.length > COMMAND_MAX_CHARS) return `Not run: this command is ${n(command.length)} characters, longer than the ${n(COMMAND_MAX_CHARS)} Lattice Aspect runs (what its approval card and its record show whole, its own limit). Put a longer script in a .ps1 file in your folder with write_file, then run that file.`;
  const lone = LONE_SURROGATE.exec(command);
  if (lone) return `Not run: this command holds a broken Unicode character (a lone surrogate at character ${n([...command.slice(0, lone.index)].length + 1)}), which would reach PowerShell changed. Write it again with whole characters.`;
  return undefined;
}
/**
 * Why a command cannot be put on an approval card as it is (undefined: it can), checked before anything is asked (review
 * M1): the card must show the owner exactly what PowerShell is given. Besides commandProblem: a control character but a tab
 * or a line break, a carriage return not followed by a line break (PowerShell reads it as one, the card does not show one),
 * an invisible format character, or anything the record's rule (record-text.ts, what the card is kept as) would hide as
 * a secret or drop. Said to the model, with how to write it so it can be shown.
 */
export function commandCardProblem(command: string, cwd: string, timeoutMs: number): string | undefined {
  const plain = commandProblem(command); if (plain) return plain;
  const at = (i: number) => n([...command.slice(0, i)].length + 1);
  const lone = /\r(?!\n)/.exec(command);
  if (lone) return `Not run: this command holds a carriage return that is not followed by a line break (at character ${at(lone.index)}). PowerShell reads it as the end of a line and the approval card does not show one, so the user could not see the command as it runs. End each line with a line break (\\n or \\r\\n).`;
  // \r\n counted as one character here, hence "about"
  const joined = command.replace(/\r\n/g, '\n'), c = control(joined);
  if (c >= 0) return `Not run: this command holds a control character (${code(joined[c]!)} at about character ${n([...joined.slice(0, c)].length + 1)}) that the approval card cannot show as PowerShell reads it. Write it with plain spaces, tabs and line breaks only.`;
  const invisible = INVISIBLE.exec(command);
  if (invisible) return `Not run: this command holds an invisible Unicode character (${code(invisible[0])}, a format or separator character, at character ${at(invisible.index)}) that the approval card does not show. Write it without one.`;
  const card = commandCard({ command, cwd, timeoutMs }), kept = cardKeeps(card.detail);
  if (kept === 'long') return `Not run: this command is too long for the approval card to show whole (it holds ${n(RECORD_TEXT_MAX - card.head.length)} characters here). Put a longer script in a .ps1 file in your folder with write_file, then run that file.`;
  if (kept === 'changed') return 'Not run: part of this command looks like a secret to Lattice Aspect (a value given to a name such as password, token or secret, the text of a key or token, or a private key), and the approval card would show [redacted] in its place, so the user could not see the command whole. Write it without that: no secret values in the command, and no value given to such a name.';
  return undefined;
}

export interface CommandResult {
  ok: boolean; text: string;
  /** The whole output as kept (within KEPT), when what text shows is cut: recall_result reads it. */
  full?: string;
  exitCode?: number; timedOut?: boolean; stopped?: boolean; limited?: boolean;
  /** Not run at all (no job, the turn ending, not Windows). */
  notRun?: boolean;
}

/** Output gathered in arrival order: whole up to KEPT characters, then its first KEPT_HEAD and its last KEPT_TAIL. */
class Output {
  private whole = ''; private head = ''; private tail = ''; total = 0;
  add(s: string) {
    if (!s) return;
    this.total += s.length;
    if (!this.head) { this.whole += s; if (this.whole.length > KEPT) { this.head = this.whole.slice(0, KEPT_HEAD); this.tail = this.whole.slice(-KEPT_TAIL); this.whole = ''; } return; }
    this.tail = (this.tail + s).slice(-KEPT_TAIL);
  }
  /** What is kept, with a note where the middle was not kept at all. */
  kept(): string { return this.head ? `${this.head}\n[… ${n(this.total - KEPT)} characters of the output were not kept here (Lattice Aspect keeps ${n(KEPT)} of a command's output: its first ${n(KEPT_HEAD)} and its last ${n(KEPT_TAIL)}) …]\n${this.tail}` : this.whole; }
}

/** What the model reads, and the whole of what was kept when that is cut (head and tail, a note between them). */
export function shownOutput(kept: string, total: number, resultId?: string): { text: string; full?: string } {
  if (kept.length <= SHOWN) return { text: kept };
  const cut = kept.length - SHOWN, id = resultId ? `recall_result with id "${resultId}"` : 'recall_result with this result\'s id';
  const note = `\n[Lattice Aspect cut ${n(cut)} characters from the middle of this output (it shows a command's first ${n(SHOWN_HEAD)} and last ${n(SHOWN_TAIL)} characters at once, its own cap). ${id} and offset ${SHOWN_HEAD} reads the cut part${total > kept.length ? `; of ${n(total)} characters in all, ${n(KEPT)} were kept` : ''}.]\n`;
  return { text: `${kept.slice(0, SHOWN_HEAD)}${note}${kept.slice(-SHOWN_TAIL)}`, full: kept };
}

/** What the job does not hold, in the words results use (review M3). */
const OUTSIDE = 'what it handed to something outside its job (the Task Scheduler, a service, WMI or COM, a program already running, an elevated process, WSL or Docker) or a program that left the job is not ended';

/**
 * The commands of one Strata turn. run() runs one command; closeAll() ends every job the turn's commands left (the turn's
 * end, however it ends) and never throws. One instance per turn. processLimit: tests only (COMMAND_PROCESS_LIMIT otherwise).
 */
export class TurnCommands {
  private readonly jobs: CommandJobs;
  private readonly keys = new Set<string>();
  /** Each job's command as the model gave it, and whether it has finished (a kept process is named by it). */
  private readonly commands = new Map<string, { command: string; finished: boolean }>();
  private readonly running = new Set<Promise<unknown>>();
  private count = 0;
  private closing?: Promise<void>;
  ran = 0;
  constructor(private readonly opts: { cwd: string; env: NodeJS.ProcessEnv; jobs?: CommandJobs; platform?: NodeJS.Platform; shell?: string; processLimit?: number }) { this.jobs = opts.jobs ?? runtimeJobs; }

  /** timeoutMs: this command's limit (0: none). signal: the turn's Stop. alive: called every few seconds while it runs
   * (the service counts a turn as quiet until its runtime reports something). */
  run(command: string, timeoutMs: number, signal: AbortSignal, alive?: () => void, resultId?: string): Promise<CommandResult> {
    const p = this.runNow(command, timeoutMs, signal, alive, resultId);
    this.running.add(p); void p.finally(() => this.running.delete(p));
    return p;
  }

  private async runNow(command: string, timeoutMs: number, signal: AbortSignal, alive?: () => void, resultId?: string): Promise<CommandResult> {
    const notRun = (text: string): CommandResult => ({ ok: false, notRun: true, text });
    if (this.closing) return notRun('Not run: the turn is ending.');
    if ((this.opts.platform ?? process.platform) !== 'win32') return notRun('Not run: Lattice Aspect runs commands on Windows only in this build.');
    if (signal.aborted) return notRun('Not run: the turn was stopped.');
    const plain = commandProblem(command); if (plain) return notRun(plain);
    const exe = realFile(this.opts.shell ?? powershellPath()), key = `strata-command:${randomUUID()}:${++this.count}`, limit = this.opts.processLimit ?? COMMAND_PROCESS_LIMIT;
    let child: ChildProcessWithoutNullStreams;
    try { child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', ENCODED_BOOT], { cwd: this.opts.cwd, env: this.opts.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) { return notRun(`Not run: Windows PowerShell could not start (${String((error as Error).message).slice(0, 200)}).`); }
    const exited = new Promise<{ code: number | null }>(resolve => { child.once('exit', code => resolve({ code })); child.once('error', () => resolve({ code: null })); });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    // the service's own stop ends the job too (its process scope), as Stop does
    trackProcess(child, () => { void this.end(key, child); });
    const owned = child.pid ? await this.jobs.ownCommand(key, child.pid, exe, limit).catch(() => undefined) : undefined;
    if (!owned) {
      // the shell holds nothing of the command yet: ending it ends everything
      try { child.kill(); } catch { /* already gone */ }
      await bounded(exited, 5000, '').catch(() => undefined);
      return notRun(`Not run: Lattice Aspect could not hold this command's processes in a Windows job${this.jobs.unavailable ? ` (${this.jobs.unavailable})` : ''}, and it runs a command only where it can end what the command starts.`);
    }
    this.keys.add(key); this.commands.set(key, { command, finished: false });
    if (signal.aborted || this.closing) { await this.end(key, child); return notRun('Not run: the turn was stopped.'); }

    const out = new Output(), started = Date.now();
    const decoders = { out: new TextDecoder('utf-8'), err: new TextDecoder('utf-8') };
    child.stdout.on('data', (b: Buffer) => out.add(decoders.out.decode(b, { stream: true })));
    child.stderr.on('data', (b: Buffer) => out.add(decoders.err.decode(b, { stream: true })));
    let timedOut = false, stopped = false, limited = false, asking = false;
    const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; void this.end(key, child); }, Math.min(timeoutMs, MAX_TIMER_SECONDS * 1000)) : undefined;
    const beat = alive ? setInterval(() => { try { alive(); } catch { /* observation only */ } }, 2000) : undefined;
    // a start refused at the process limit ends the command (review of 2026-11-11, fix 2)
    const watch = setInterval(() => { if (asking || limited) return; asking = true; void this.jobs.limitHit(key).then(hit => { if (hit && !limited) { limited = true; void this.end(key, child); } }, () => undefined).finally(() => { asking = false; }); }, LIMIT_POLL_MS);
    const onStop = () => { stopped = true; void this.end(key, child); };
    signal.addEventListener('abort', onStop, { once: true });
    try {
      child.stdin.on('error', () => undefined);
      child.stdin.end(shellInput(command));
      const { code } = await exited;
      // something the command started may still hold its output open: what arrived is read, then the pipes are let go
      await bounded(closed, 1500, '').catch(() => { child.stdout.destroy(); child.stderr.destroy(); });
      out.add(decoders.out.decode()); out.add(decoders.err.decode());
      this.ran++;
      // ended by Agentic OS (its limit, Stop, the process limit) it left nothing; finished by itself, what it left may be kept
      if (!limited && !timedOut && !stopped) { const entry = this.commands.get(key); if (entry) entry.finished = true; }
      const took = seconds(Date.now() - started), shown = shownOutput(out.kept(), out.total, resultId);
      const body = shown.text.trim() ? shown.text : '(no output)', full = shown.full ? { full: shown.full } : {};
      if (limited) return { ok: false, limited: true, text: `Lattice Aspect ended this command: it reached ${n(limit)} processes alive at once (Lattice Aspect's own limit for one command), and starting another was refused. It ended everything in the command's job; ${OUTSIDE}. Output until then:\n${body}`, ...full };
      if (timedOut) return { ok: false, timedOut: true, text: `Lattice Aspect stopped this command after ${seconds(timeoutMs)} (its time limit), and ended everything in its job; ${OUTSIDE}. Output until then:\n${body}`, ...full };
      if (stopped) return { ok: false, stopped: true, text: `Stopped: the turn was stopped, and Lattice Aspect ended this command and everything in its job; ${OUTSIDE}. Output until then:\n${body}`, ...full };
      const exitCode = code ?? -1;
      return { ok: exitCode === 0, exitCode, text: `Exit code ${exitCode} (${took}).\n${body}`, ...full };
    } finally {
      if (timer) clearTimeout(timer);
      if (beat) clearInterval(beat);
      clearInterval(watch);
      signal.removeEventListener('abort', onStop);
    }
  }

  /** Ends one command's whole job (its time limit, Stop, the process limit); the shell alone when its job cannot be ended. */
  private async end(key: string, child?: ChildProcessWithoutNullStreams): Promise<void> {
    const r = await this.jobs.endJob(key).catch(() => ({ result: 'refused' as const }));
    if (r.result !== 'ended' && child && child.exitCode === null) { try { child.kill(); } catch { /* already gone */ } }
  }

  /** The turn's end, however it ends: every job its commands left is ended, then let go (kill-on-close covers one that
   * could not be ended). Bounded; never throws. normal: the turn finished normally (its generation): the job of a command
   * that finished by itself and still has members running is held instead (runtime-job.ts holdAfterExit), for the service
   * to keep as a named process of the conversation or to end exactly as here (kept-processes.ts, 2026-11-20). */
  closeAll(normal?: { generation: string }): Promise<void> {
    this.closing ??= (async () => {
      const held = new Set<string>();
      const work = (async () => {
        for (const key of [...this.keys]) {
          const entry = this.commands.get(key);
          if (normal && entry?.finished && this.jobs.members && this.jobs.holdAfterExit) {
            const atExit = jobAtExit(await this.jobs.members(key).catch(() => ({ attached: false, members: [] })));
            if (atExit?.live) { this.jobs.holdAfterExit(key, normal.generation, { atExit, command: entry.command, release: () => this.endAndLetGo(key) }); held.add(key); continue; }
          }
          await this.jobs.endJob(key).catch(() => undefined);
        }
        await Promise.allSettled([...this.running]);
      })();
      await bounded(work, CLOSE_MS, '').catch(() => undefined);
      for (const key of this.keys) { if (held.has(key)) continue; try { this.jobs.detach(key); } catch { /* its handle closes with the broker */ } }
      this.keys.clear();
    })();
    return this.closing;
  }
  /** A held job the service did not keep: ended and let go, as closeAll ends every other. */
  private async endAndLetGo(key: string) { await bounded(this.jobs.endJob(key), CLOSE_MS, '').catch(() => undefined); try { this.jobs.detach(key); } catch { /* its handle closes with the broker */ } }
}

/** The owner's answer to a command's approval (it waits until the owner answers or the turn stops; no time limit). */
export type CommandDecision = RuntimeAnswer['decision'];
/** The approval a command waits for (Ask every time, Within scope): through the same Requests path as a Strata edit. The
 * card holds the command whole (commandCard); the caller has checked it can (commandCardProblem). Resolves with the
 * owner's decision; rejects when the turn stops while it waits. */
export function askToRun(sink: RuntimeSink, signal: AbortSignal, x: { nativeTurnId: string; callId: string; command: string; cwd: string; timeoutMs: number }): Promise<CommandDecision> {
  return new Promise((resolve, reject) => {
    const id = `local-${x.callId}-${randomUUID().slice(0, 8)}`;
    let waiting = true;
    const abort = () => { waiting = false; reject(coded('Stopped while waiting for approval.', 'CANCELLED')); };
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    const card = commandCard(x);
    sink.request({ id, nativeTurnId: x.nativeTurnId, itemId: x.callId, kind: 'approval', title: card.title,
      args: { command: x.command, cwd: x.cwd, timeoutSeconds: Math.round(x.timeoutMs / 1000) },
      detail: card.detail, scope: x.cwd, questions: [],
      decisions: ['allow-once', 'deny', 'cancel'], signal,
      respond: async (answer) => {
        if (!waiting || signal.aborted) throw coded('The runtime request is no longer waiting.', 'STALE');
        waiting = false; signal.removeEventListener('abort', abort); resolve(answer.decision);
        return 'sent';
      },
    });
  });
}

/** A command call's time limit: what the model named (seconds), else Agentic OS's two minutes, never past the owner's
 * ceiling (0: none) nor past what Node's timer holds (MAX_TIMER_SECONDS, about 24 days, which would otherwise fire at once).
 * Says when the model's figure was lowered. */
export function commandTimeout(asked: unknown, ceilingSeconds: number): { ms: number; note?: string } {
  const named = typeof asked === 'number' && Number.isFinite(asked) && asked > 0 ? Math.ceil(asked) : undefined;
  const want = named ?? COMMAND_DEFAULT_SECONDS;
  if (ceilingSeconds > 0 && want > ceilingSeconds) return { ms: ceilingSeconds * 1000, note: `timeout_seconds ${named} is past this agent's ceiling of ${n(ceilingSeconds)} seconds (set in its permissions, under Commands), so it was ${n(ceilingSeconds)}.` };
  if (want > MAX_TIMER_SECONDS) return { ms: MAX_TIMER_SECONDS * 1000, note: `timeout_seconds ${named} is longer than Lattice Aspect can time one command (${n(MAX_TIMER_SECONDS)} seconds, about 24 days, the most its timer holds), so it was ${n(MAX_TIMER_SECONDS)}.` };
  return { ms: want * 1000 };
}
