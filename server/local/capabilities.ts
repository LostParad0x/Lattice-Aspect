import fs from 'node:fs';
import { coded } from '../lib/http.js';
import { BACKENDS } from './backends.js';
import { runOffThread, type CommandResult, type RunCommand } from './hardware.js';
import { executableProblem } from './profiles.js';
import type { PauseGate } from '../../shared/pause.js';
import type { CapabilitiesReport, DevicesReport, LlamaCapabilities, LlamaDevice } from '../../shared/local-profiles.js';

/**
 * What an installed llama.cpp build can do (cockpit plan C2, 2026-11-21; docs/LOCAL-MODELS.md §15). The owner's rule is
 * no version pins: ask the program. So the build's own `--help` is read and parsed, and each server setting of a launch
 * profile is offered only when its flag (and value) is listed there (shared/local-profiles.ts capabilityProblems). The
 * build's own `--list-devices` names the devices it can use.
 *
 * What it does, and nothing more:
 * - Runs `<llama-server> --help` (15 s limit) or `<llama-server> --list-devices` (20 s limit), each on a worker thread
 *   (providers/cli-thread.ts, as detect.ts runs its commands): no shell, the service's environment as runCli builds it,
 *   one command at a time across both. At most the first 1 MiB of what it prints is read (the worker itself holds at most
 *   16 MiB of a longer output).
 * - The program must pass the launch profiles' own check first (executableProblem: the full path of llama-server.exe by
 *   name, never another program or a shell) and exist. Refused while Agentic OS is paused, as Start is. A build Agentic OS
 *   installed (cockpit plan C4) must still be the file it put in place, by its recorded SHA-256, before either read runs it
 *   (programCheck, the same check a profile's Start makes).
 * - A help read is kept by the program's path with its size and modified time, so an updated build is read again; a
 *   failed read is not kept. The device list is read each time it is asked for (free memory changes).
 * Only the routes (behind the page key, this start's approval token and the Origin) and a profile's Start ask for a read.
 */

const HELP_MS = 15_000, DEVICES_MS = 20_000, OUTPUT_CAP = 1024 * 1024;
const LLAMA = BACKENDS.find(b => b.kind === 'llama-cpp')!;

/** A flag line: starts at the left edge with a dash (description lines are indented). Its head runs to the first gap of
 * two or more spaces that does not follow a comma (`-ctk,  --cache-type-k TYPE   KV cache…`). */
const HEAD = /^(.*?[^,\s])\s{2,}\S/;
const FLAG = /(?:^|[\s,])(-{1,2}[A-Za-z][\w.+-]*)/g;

interface Entry { flags: string[]; head: string; text: string }

/** The help's entries: each flag line's flags, its head, and its head and description lines joined. */
function entries(help: string): Entry[] {
  const out: Entry[] = [];
  let cur: Entry | undefined;
  for (const raw of help.replace(/\r/g, '').split('\n')) {
    if (/^-{3,}/.test(raw)) { cur = undefined; continue; }
    if (/^-/.test(raw)) {
      const head = (HEAD.exec(raw)?.[1] ?? raw).trim(), flags = [...head.matchAll(FLAG)].map(m => m[1]!);
      if (!flags.length) { cur = undefined; continue; }
      cur = { flags, head, text: raw.trim() };
      out.push(cur);
    } else if (cur && /^\s+\S/.test(raw)) cur.text += ` ${raw.trim()}`;
    else if (!raw.trim()) continue;
    else cur = undefined;
  }
  return out;
}

/** The values an entry lists: "allowed values: a, b, c" in its description, a list in its placeholder (`none,draft-mtp`,
 * `{none,linear}`, `[on|off|auto]`), or "- name:" items under it. Empty when none is found. */
function valuesOf(e: Entry): string[] {
  const allowed = /allowed values:\s*([^()]*?)(?:\(|$)/i.exec(e.text)?.[1];
  if (allowed) return allowed.split(/[,\s]+/).map(s => s.trim()).filter(s => /^[\w.+-]+$/.test(s));
  const last = e.flags[e.flags.length - 1]!, after = e.head.slice(e.head.lastIndexOf(last) + last.length).trim();
  const list = /^[[{]?([a-z0-9][a-z0-9.+-]*(?:[,|][a-z0-9][a-z0-9.+-]*)+)[\]}]?$/.exec(after)?.[1];
  if (list) return list.split(/[,|]/);
  const items = [...e.text.slice(e.head.length).matchAll(/(?:^|\s)-\s([a-z0-9][a-z0-9.+-]*):/g)].map(m => m[1]!);
  return [...new Set(items)];
}

/** Parse a llama-server --help. Never throws: a help shaped differently yields fewer flags and values, never a crash. */
export function parseHelp(help: string, at = new Date().toISOString()): LlamaCapabilities {
  const all = entries(typeof help === 'string' ? help : ''), flags = [...new Set(all.flatMap(e => e.flags))];
  const of = (flag: string) => { const e = all.find(x => x.flags.includes(flag)); return e ? valuesOf(e) : []; };
  const fa = of('--flash-attn');
  return { flags, specTypes: of('--spec-type'), kvTypes: of('--cache-type-k'), loadModes: of('--load-mode'), flashAttention: flags.includes('--flash-attn') && ['on', 'off', 'auto'].every(v => fa.includes(v)), at };
}

/**
 * Parse a llama-server --list-devices: lines like `  Vulkan1: AMD Radeon AI PRO R9700 (32624 MiB, 31707 MiB free)`.
 * The "free" figure is the backend's own per-process budget, and the hardware research found it can be too high
 * (llama.cpp said 15,061 MiB free when nvidia-smi said 11,806: docs/research/local-backends-windows.md §4 row 7), so the
 * page labels it "as the build reports it" and the fit never uses it.
 */
export function parseDevices(text: string): LlamaDevice[] {
  const out: LlamaDevice[] = [];
  for (const line of (typeof text === 'string' ? text : '').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z][A-Za-z0-9_]{0,30}\d+):\s*(.+?)\s*\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)\s*$/.exec(line);
    if (m && out.length < 32) out.push({ id: m[1]!, name: m[2]!.slice(0, 120), totalMiB: Number(m[3]), freeMiB: Number(m[4]) });
  }
  return out;
}

export interface CapabilityReaderOptions {
  run?: RunCommand;
  pause?: PauseGate;
  helpMs?: number;
  devicesMs?: number;
  now?: () => number;
  /** Before either read runs the program (review of cockpit plan C4): a refusal's sentence when it is a build Agentic OS
   * installed that is no longer the file it put in place (LocalEngines.programProblem, the same check a profile's Start
   * makes); undefined for any other program. */
  programCheck?: (executable: string) => Promise<string | undefined>;
}

const seconds = (ms: number) => { const n = Math.max(1, Math.round(ms / 1000)); return `${n} second${n === 1 ? '' : 's'}`; };
const failure = (what: string, r: CommandResult, ms: number) => (r.timedOut ? `${what} did not finish within ${seconds(ms)} and was ended.` : `${what} failed${r.code !== null ? ` with exit code ${r.code}` : ''}: ${(r.stderr || r.stdout || 'it printed nothing').replace(/\s+/g, ' ').trim().slice(0, 200)}`);

/** Reads a build's help and device list, one command at a time, and keeps each help read by path, size and time. */
export class CapabilityReader {
  private readonly kept = new Map<string, { size: number; mtimeMs: number; capabilities: LlamaCapabilities }>();
  private readonly listed = new Map<string, LlamaDevice[]>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly run: RunCommand;
  constructor(private readonly opts: CapabilityReaderOptions = {}) { this.run = opts.run ?? runOffThread; }

  private now() { return this.opts.now?.() ?? Date.now(); }

  /** The program checks every read applies, and the file's identity for the cache. */
  private check(executable: unknown): { file: string; size: number; mtimeMs: number } {
    const problem = executableProblem(LLAMA, executable);
    if (problem) throw coded(problem, 'BAD_REQUEST');
    let st: fs.Stats;
    try { st = fs.statSync(executable as string); } catch { throw coded(`The program ${executable as string} does not exist.`, 'BAD_REQUEST'); }
    if (!st.isFile()) throw coded(`The program ${executable as string} does not exist.`, 'BAD_REQUEST');
    return { file: executable as string, size: st.size, mtimeMs: st.mtimeMs };
  }
  private held(what: string): void { const h = this.opts.pause?.holding(); if (h) throw coded(`${h} ${what} was not read.`, 'PAUSED'); }
  /** A build Agentic OS installed must still be the file it put in place before it is run. */
  private async unchanged(file: string): Promise<void> { const changed = await this.opts.programCheck?.(file); if (changed) throw coded(changed, 'BAD_REQUEST'); }
  /** One command at a time across both reads. */
  private serial<T>(job: () => Promise<T>): Promise<T> { const next = this.queue.then(job, job); this.queue = next.catch(() => undefined); return next; }
  private key(file: string) { return file.toLowerCase(); }

  /** The kept read for a program, if it is still the same file; never starts a process (a profile's save uses this). */
  cached(executable: string): LlamaCapabilities | undefined {
    const k = this.kept.get(this.key(executable));
    if (!k) return undefined;
    try { const st = fs.statSync(executable); return st.size === k.size && st.mtimeMs === k.mtimeMs ? k.capabilities : undefined; } catch { return undefined; }
  }

  /** `<llama-server> --help`, parsed: the kept read when the file is unchanged, else one run. A run that fails or times
   * out comes back as a problem in plain words (not kept); a refused program or a pause throws. */
  async readCapabilities(executable: unknown): Promise<CapabilitiesReport> {
    const id = this.check(executable);
    const hit = this.cached(id.file);
    if (hit) return { executable: id.file, capabilities: hit };
    this.held('Its help');
    return this.serial(async () => {
      const again = this.cached(id.file);
      if (again) return { executable: id.file, capabilities: again };
      await this.unchanged(id.file);
      const ms = this.opts.helpMs ?? HELP_MS, r = await this.run(id.file, ['--help'], ms);
      if (r.timedOut) return { executable: id.file, problem: failure('llama-server --help', r, ms) };
      const out = (r.stdout.trim() ? r.stdout : r.stderr) ?? '', long = out.length > OUTPUT_CAP;
      const capabilities = parseHelp(long ? out.slice(0, OUTPUT_CAP) : out, new Date(this.now()).toISOString());
      if (!capabilities.flags.length) return { executable: id.file, problem: r.ok ? 'llama-server --help printed nothing that reads as a list of flags.' : failure('llama-server --help', r, ms) };
      if (long) capabilities.note = 'Its help was longer than 1 MiB; only the first 1 MiB was read.';
      this.kept.set(this.key(id.file), { size: id.size, mtimeMs: id.mtimeMs, capabilities });
      return { executable: id.file, capabilities };
    });
  }

  /** `<llama-server> --list-devices`, parsed, each time it is asked for. */
  async listDevices(executable: unknown): Promise<DevicesReport> {
    const id = this.check(executable);
    this.held('Its device list');
    return this.serial(async () => {
      await this.unchanged(id.file);
      const ms = this.opts.devicesMs ?? DEVICES_MS, r = await this.run(id.file, ['--list-devices'], ms), at = new Date(this.now()).toISOString();
      if (r.timedOut) return { executable: id.file, problem: failure('llama-server --list-devices', r, ms), at };
      const text = `${r.stdout}\n${r.stderr}`.slice(0, OUTPUT_CAP * 2), devices = parseDevices(text);
      if (!devices.length && !r.ok) return { executable: id.file, problem: failure('llama-server --list-devices', r, ms), at };
      if (devices.length) this.listed.set(this.key(id.file), devices);
      return { executable: id.file, devices, at };
    });
  }

  /** The devices a build listed the last time it was asked in this run of the app (2026-11-23): which card a running server
   * of ours is on, for the one-press card's fit lines (local-setup.ts heldMemory). Never starts a process; ids only, their
   * free figures are not used. */
  devices(executable: string): LlamaDevice[] | undefined { return this.listed.get(this.key(executable)); }
}
