import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { getSystemErrorMap } from 'node:util';
import type { OwnedProcessIdentity } from '../../../shared/unified.js';
import { SPAWN_STARTER_DEFAULT } from '../../../shared/types.js';
import type { RuntimeStart, StarterNews } from './contract.js';
import { assertProcessScopeOpen } from '../../lib/process-scope.js';
import { runtimeJobs, type RuntimeJobs, type StartReply, type StartWatch } from './runtime-job.js';
import { inspectWindowsProcess } from './windows-process.js';

/**
 * Runtimes started off the service's thread (spawn package, 2026-11-13; the owner: "It needs to feel like the user is using
 * a CLI or Native app").
 *
 * What the second was, measured on the owner's PC with `--version`, five ways (the package's report has the tables): Node's
 * spawn() held its thread 986 ms for the installed claude.exe, 789 ms for the bundled one, 785 ms for agy.exe, 570 ms for
 * grok.exe, 320 ms for codex.exe and 7 ms for hermes.exe. CreateProcessW called directly, the process created suspended and
 * never run, cost the same, all of it kernel time in the calling thread, while mapping the same file as an image took
 * 0.1 to 3 ms; stdio, the environment and windowsHide changed nothing; a second start right after the first cost the same;
 * a 115 KB executable with 100 MB or 200 MB appended (bytes never mapped) cost 275 ms or 540 ms whatever those bytes were.
 * So process creation itself reads the whole executable in the creating thread, on every launch: no option of a spawn
 * shortens it, and only a thread other than the service's can wait for it.
 *
 * So a runtime is started by the job broker (runtime-job.ts, spawn), on a thread of its own, and this module gives its
 * adapter the same thing a spawn would have, at once: a child process whose stdio are streams that exist from the start
 * (writes wait in them until the runtime's pipes are open, which they are before it runs its first instruction).
 *
 * The guarantees, kept as they were:
 * - Handles. Inheritance on Windows copies only the creating process's inheritable handles. A runtime is created in the
 *   broker with an explicit list of the three handles it inherits (its stdio), so it inherits nothing else there, whatever
 *   else is being created beside it; its pipes' ends in this service are pipe server instances libuv creates
 *   non-inheritable, so nothing this service spawns can inherit them. Two starts cannot hand each other's pipes to their
 *   children: that would need one process's spawn to copy a handle that is either not in its process or not inheritable.
 * - Ownership. Created suspended inside the broker's lifetime job and a job of its own nested in it, both from creation,
 *   its image checked against the executable asked for (by the file's identity, whatever names it), and only then resumed:
 *   in its job before its first instruction (a spawn put it in its job only after it had started). Its identity comes from the handle it was created with and is recorded in
 *   custody by its adapter before any input, as before (ownedProcess identify). Its binary is pinned as before (pin() just
 *   before the start, verify() before input; the broker refuses an image other than the one asked for). It is ended by
 *   owned-process.ts as before: its job (endJob), or its own handle (terminate), never its number.
 * - A starter that dies (the review of 2026-11-13, keeping docs/DECISIONS.md "Runtime jobs deliberately have none"). A
 *   runtime is created in the broker's lifetime job, which has libuv's flags for a service's children (kill-on-close
 *   among them) and whose handle is held twice: by the broker and, as a copy, by this service. It closes, and ends what
 *   is in it, only when both are gone: when this service exits (the broker, its child in libuv's job, goes with it), as a
 *   service's own children end with it; never when only the broker goes while the service lives. Then its runtimes run
 *   on, with what they started: their own jobs have no kill-on-close (theirs only until they are resumed, so a broker that
 *   goes mid-start leaves nothing suspended behind), and the copies of their process and job handles this service holds
 *   let the next broker take them back (runtime-job.ts reclaim): their exit, Stop, job evidence and custody go on as before.
 *   A runtime no broker can take back is watched and ended by its exact identity (orphaned) until a later broker takes it
 *   back; an end seen that way has no readable code and is reported with none (null), never as a failure code.
 * - Streams. Its stdio are named pipes, as libuv's are: this service holds overlapped server ends, the runtime synchronous
 *   client ends with libuv's access for a child's end, 64 KB buffers. Bytes reach the adapter in the order written, a reader
 *   that stops stops the runtime's writes (pause and resume), and the end of a stream is the end of its pipe.
 *
 * The switch: AGENTIC_OS_SPAWN_STARTER=off (or 0, false, no) starts every runtime with Node's own spawn, exactly as before.
 * Off (here or in Settings) changes only how runtimes start: the broker, which every caller shares, still reads its requests
 * in C# and makes its lifetime job (with its copy in this service) when it warms up; with no runtime started through it,
 * nothing is created in that job and no runtime's handles are copied here.
 * Only the runtimes whose start costs the service's thread and that have been run through it on stand-ins use it (STARTER):
 * Claude, Codex, Antigravity (agy) and Grok. Hermes (7 ms) and Cursor (its launcher is a .cmd, so the service starts only
 * cmd.exe, about 5 ms) are left on spawn; Local Strata starts no runtime process.
 */
export type StarterRuntime = 'claude' | 'codex' | 'antigravity' | 'grok' | 'hermes' | 'cursor' | 'opencode';
// OpenCode's ACP wrapper starts a private server child before initialize. It must therefore enter the broker-created job
// at process creation, rather than being attached after the wrapper has had a chance to create that child.
export const STARTER: ReadonlySet<StarterRuntime> = new Set<StarterRuntime>(['claude', 'codex', 'antigravity', 'grok', 'opencode']);
export const STARTER_SWITCH = 'AGENTIC_OS_SPAWN_STARTER';
export function starterOn(env: NodeJS.ProcessEnv = process.env): boolean { return !['off', '0', 'false', 'no'].includes(String(env[STARTER_SWITCH] ?? '').trim().toLowerCase()); }

/**
 * The owner's setting (Settings › Advanced, "Start agents in the background"; the workspace preference `spawnStarter`,
 * stored as he chose it, on or off, and SPAWN_STARTER_DEFAULT until he has), asked at every start, so a change takes effect
 * at the next start with no restart (server/app.ts gives it the store). Off: Node's spawn, exactly as before. The
 * environment value still wins when it says off.
 */
let preferred: () => boolean = () => SPAWN_STARTER_DEFAULT;
export function setStarterPreference(read: () => boolean): void { preferred = read; }
export function starterPreferred(): boolean { try { return preferred() === true; } catch { return SPAWN_STARTER_DEFAULT; } }

/** The turn's activity line when a start the starter would have made went to Node's spawn because the starter could not
 * make it, decided before any process of that start ran (runtime-job.ts startRuntime's retry). Plain words, no path. */
export const SPAWN_FALLBACK_LINE = 'Lattice Aspect’s starter could not start this agent, so it was started the usual way, which holds the app while it starts (up to a second).';
/** The turn's activity line when Windows refused to take kill-on-close off a started runtime's job (runtime-job.ts SpawnIn's
 * cleared; second review, B5): against what a runtime job is meant to be, so it is said. Plain words, no path. */
export const KILL_ON_CLOSE_LINE = 'Windows would not let Lattice Aspect take kill-on-close off this agent’s job, so what the agent starts ends with that job, and the agent itself ends if Lattice Aspect’s starter stops.';

/** At most this many starts are with the broker at once; more wait their turn (each is a CreateProcess of several hundred
 * milliseconds of kernel time on a thread of the broker's). */
export const MAX_STARTING = 4;
/** How long a connection to a start's pipe has to show its tag. */
const TAG_MS = 15_000;
/** After a broker went before it answered: how long its last connections to a start's pipe may take to be seen here. */
const CONNECT_GRACE_MS = 250;

/** The file a path names, links and junctions followed (the image Windows reports for a process started from it). */
export function realPath(file: string): string { try { return fs.realpathSync.native(file); } catch { return file; } }

/** libuv's quote_cmd_arg (src/win/process.c), as Node passes every argument of a spawn without a shell. */
export function quoteArg(arg: string): string {
  if (!arg.length) return '""';
  if (!/[ \t"]/.test(arg)) return arg;
  if (!/["\\]/.test(arg)) return `"${arg}"`;
  // walked from its end: backslashes before a quote or before the end are doubled, and each quote is escaped
  let reversed = '', quoteHit = true;
  for (let i = arg.length; i > 0; --i) {
    const c = arg[i - 1]!;
    reversed += c;
    if (quoteHit && c === '\\') reversed += '\\';
    else if (c === '"') { quoteHit = true; reversed += '\\'; }
    else quoteHit = false;
  }
  return `"${reversed.split('').reverse().join('')}"`;
}
/** The command line Node and libuv build for spawn(file, args): argv[0] is the file as given. */
export function commandLine(file: string, args: readonly string[]): string { return [file, ...args].map(quoteArg).join(' '); }

/** libuv's required_vars (src/win/process.c make_program_env): added from this process's environment when missing. */
const REQUIRED = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'];
const nameOf = (entry: string) => { const at = entry.indexOf('=', 1); return at < 0 ? entry : entry.slice(0, at); };
/**
 * The environment block Node and libuv give a child for env (Windows): Node's part (keys in sorted order, the first of each
 * name ignoring case, no undefined value, `${key}=${value}`), then libuv's (each of its required variables this block lacks,
 * from this process's own environment when set there, under libuv's upper-case name), sorted by name ignoring case.
 */
export function environmentBlock(env: NodeJS.ProcessEnv, parent: NodeJS.ProcessEnv = process.env): string[] {
  const keys: string[] = [];
  for (const key in env) keys.push(key);
  keys.sort();
  const seen = new Set<string>(), pairs: string[] = [];
  for (const key of keys) {
    const upper = key.toUpperCase();
    if (seen.has(upper)) continue;
    seen.add(upper);
    const value = env[key];
    if (value === undefined) continue;
    const entry = `${key}=${value}`;
    if (entry.includes('\0')) throw Object.assign(new TypeError(`The argument 'options.env['${key}']' must be a string without null bytes.`), { code: 'ERR_INVALID_ARG_VALUE' });
    pairs.push(entry);
  }
  const names = new Set(pairs.map((p) => nameOf(p).toUpperCase()));
  for (const name of REQUIRED) if (!names.has(name)) { const value = parent[name]; if (value !== undefined) pairs.push(`${name}=${value}`); }
  return pairs.sort((a, b) => { const x = nameOf(a).toUpperCase(), y = nameOf(b).toUpperCase(); return x < y ? -1 : x > y ? 1 : 0; });
}

/** Node's error for a spawn the system refused, from the Win32 code CreateProcessW gave (libuv's translation). */
const WIN32_TO_UV: Record<number, string> = { 2: 'ENOENT', 3: 'ENOENT', 267: 'ENOENT', 5: 'EPERM', 740: 'EACCES', 87: 'EINVAL', 206: 'ENAMETOOLONG', 8: 'ENOMEM', 14: 'ENOMEM', 193: 'EFTYPE' };
const uvErrno = (name: string) => { for (const [errno, [n]] of getSystemErrorMap()) if (n === name) return errno; return -4094; };
function spawnError(file: string, args: readonly string[], reply: Extract<StartReply, { result: 'failed' }>): NodeJS.ErrnoException {
  if (reply.stage === 'create') {
    const name = WIN32_TO_UV[reply.code] ?? 'UNKNOWN';
    return Object.assign(new Error(`spawn ${file} ${name}`), { errno: uvErrno(name), code: name, syscall: `spawn ${file}`, path: file, spawnargs: [...args] });
  }
  // what is true of each: a start whose broker went or was ended before it answered ends with it whatever it had begun (its
  // job kept kill-on-close until the runtime was resumed, and it is answered right after); every other stage is decided
  // before the runtime was resumed, and the process it made, if any, was ended without ever running
  const after = reply.stage === 'broker-lost' ? 'The starter stopped while it was starting this agent, and what it had begun to start ended with it. Nothing was sent to the agent.'
    : reply.stage === 'timeout' ? 'The starter did not answer, so Lattice Aspect ended it, and what it had begun to start with it. Nothing was sent to the agent.'
    : reply.stage === 'stuck' && reply.kept ? 'The starter did not answer in time and was kept running, as it holds other work (a terminal, a command or another agent); Lattice Aspect asked it to stop this start. Nothing was sent to the agent.'
    : reply.stage === 'stuck' ? 'The starter did not answer and could not be ended. Nothing was sent to the agent.'
    : reply.stage === 'identity' ? 'Its process started but could not be identified, so it was ended. Nothing was sent to the agent.'
    : reply.stage === 'stopped' ? 'Lattice Aspect was closing, so this start was stopped. Nothing was sent to the agent.'
    : reply.stage === 'stalled' ? 'The starter did not answer in time, so this start was cancelled and never runs. Nothing was sent to the agent.'
    : reply.stage === 'probe-start-unconfirmed' ? 'The OpenCode safety check may have started. It’s listed in Unfinished programs.'
    : 'Nothing ran.';
  return Object.assign(new Error(`Lattice Aspect could not start ${path.basename(file)} through its runtime starter (${reply.stage}, ${reply.code}). ${after}`), { code: 'UNAVAILABLE', errno: uvErrno('UNKNOWN'), syscall: `spawn ${file}`, path: file, spawnargs: [...args] });
}

/** The runtime's stdout or stderr: a stream from the start, fed by its pipe once that is open. */
class LateReadable extends Readable {
  private source?: Readable;
  private pulling = false;
  private done = false;
  /** Told once, when its pipe has ended (or will never come). */
  onEnded?: () => void;
  /** socket: the pipe's server end (a started runtime), or a spawned child's own stdout or stderr (fallBack). */
  attach(socket: Readable) {
    this.source = socket;
    socket.on('data', (chunk: Buffer) => { if (!this.push(chunk)) { this.pulling = false; socket.pause(); } });
    // the end of the pipe: every handle to its client end closed (the runtime, and anything that inherited it from it)
    socket.once('end', () => this.finish());
    socket.once('close', () => this.finish());
    socket.on('error', () => this.finish());
    // a pipe that ended before it was attached (everything read, its runtime gone before its start was decided: third
    // review, 4) ends here at once, its end already told
    if (socket.readableEnded || socket.destroyed) { this.finish(); return; }
    if (this.pulling) socket.resume();
  }
  /** No pipe will come (the start failed or was cancelled), or it is gone: the stream ends. */
  finish() { if (this.done) return; this.done = true; this.push(null); this.source?.destroy(); this.onEnded?.(); }
  get finished() { return this.done; }
  override _read() { this.pulling = true; this.source?.resume(); }
  override _destroy(error: Error | null, callback: (error?: Error | null) => void) { this.source?.destroy(); callback(error); }
}

/** The runtime's stdin: writable from the start; what is written waits here until its pipe is open, then goes in order. */
class LateWritable extends Writable {
  target?: Writable;
  private waiting: Array<() => void> = [];
  private failed?: Error;
  /** socket: the pipe's server end (a started runtime), or a spawned child's own stdin (fallBack). */
  attach(socket: Writable) {
    this.target = socket;
    socket.on('error', (error) => this.destroy(error));
    for (const go of this.waiting.splice(0)) go();
  }
  /** No pipe will come: what waits, and anything written later, fails as a write to a child that is gone. */
  fail() { this.failed = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: uvErrno('EPIPE'), syscall: 'write' }); for (const go of this.waiting.splice(0)) go(); }
  private when(go: () => void) { if (this.target || this.failed) go(); else this.waiting.push(go); }
  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.when(() => {
      const target = this.target;
      if (!target) return callback(this.failed);
      if (target.write(chunk, encoding)) callback(); else target.once('drain', () => callback());
    });
  }
  override _final(callback: (error?: Error | null) => void) { this.when(() => { const target = this.target; if (!target) return callback(); target.end(() => callback()); }); }
  override _destroy(error: Error | null, callback: (error?: Error | null) => void) { this.target?.destroy(); callback(error); }
}
// what waits to be written counts here and in the pipe's own buffer, as a spawned child's stdin counts its socket's
Object.defineProperty(LateWritable.prototype, 'writableLength', { configurable: true, get(this: LateWritable) { return (Reflect.get(Writable.prototype, 'writableLength', this) as number) + (this.target?.writableLength ?? 0); } });

/**
 * Whether the process of an exact identity still runs: true (that same process, alive), false (gone, its number reused, or
 * exited), undefined (cannot tell). A process that has exited but that something still holds a handle to reads as gone
 * (runtime-job.ts Inspect looks at its creation time and its end before its image, which Windows no longer gives for it;
 * before 2026-11-23 it read as inaccessible). One that reads inaccessible is looked at once more, by number only: that look
 * only ever concludes "ended"; a number now used by another process reads as running, which keeps custody as it is.
 */
async function stillRunning(identity: OwnedProcessIdentity): Promise<boolean | undefined> {
  const seen = await inspectWindowsProcess(identity.pid, identity);
  if (seen.state === 'same') return true;
  if (seen.state === 'gone' || seen.state === 'reused') return false;
  try { process.kill(identity.pid, 0); return undefined; } catch { return false; }
}

/** Reads exactly n bytes from a paused socket; what follows them stays in it, in order. */
function readExactly(socket: net.Socket, n: number, ms: number, closeEnds = false): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: Buffer | undefined) => { if (settled) return; settled = true; clearTimeout(timer); socket.off('readable', onReadable); socket.off('end', onEnd); socket.off('error', onEnd); if (closeEnds) socket.off('close', onEnd); resolve(value); };
    const onReadable = () => { const head = socket.read(n) as Buffer | null; if (head) finish(head.length === n ? head : undefined); };
    const onEnd = () => finish(undefined);
    const timer = setTimeout(() => finish(undefined), ms);
    socket.on('readable', onReadable); socket.once('end', onEnd); socket.once('error', onEnd);
    if (closeEnds) socket.once('close', onEnd);
  });
}

let starting = 0;
const queue: Array<() => void> = [];
function slot(): Promise<() => void> {
  const release = () => { starting--; queue.shift()?.(); };
  if (starting < MAX_STARTING) { starting++; return Promise.resolve(release); }
  return new Promise((resolve) => queue.push(() => { starting++; resolve(release); }));
}

export interface StartOptions { cwd?: string; env?: NodeJS.ProcessEnv; windowsHide?: boolean; signal?: AbortSignal }
/** key: the job this runtime is started in (the generation, as ownedProcess names it), or none (the start then names its
 * own and lets it go after the exit). executable: the image it must turn out to be (its real path). */
export interface StartJob extends Pick<StartWatch, 'bindProbeBroker' | 'beforeProbeDispatch'> { key?: string; executable: string; /** This runtime's private server child must never begin outside custody. */ requiredBroker?: boolean; openCodeProbe?: true }

/**
 * A runtime started by the broker, shaped as the child process its adapter (and the Agent SDK's spawnClaudeCodeProcess)
 * uses: pid once it has started; stdin, stdout and stderr at once; killed, exitCode and signalCode; kill; 'spawn', 'exit',
 * 'close' and 'error' as Node emits them (a refused start emits 'error' and then 'close' with a negative code; kill emits
 * 'exit' and 'close' with the signal; 'close' follows 'exit' once stdout and stderr have both closed).
 */
export class StartedChild extends EventEmitter {
  pid: number | undefined;
  readonly stdin = new LateWritable();
  readonly stdout = new LateReadable();
  readonly stderr = new LateReadable();
  readonly stdio: [LateWritable, LateReadable, LateReadable] = [this.stdin, this.stdout, this.stderr];
  readonly spawnfile: string;
  readonly spawnargs: string[];
  readonly key: string;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  /** The identity the broker read from the handle it created the runtime with. */
  identity?: OwnedProcessIdentity;
  /** Settles once the start is decided: true when the runtime is running (pid set), false when it never ran. */
  readonly started: Promise<boolean>;
  private settleStart!: (running: boolean) => void;
  private state: 'starting' | 'running' | 'exited' = 'starting';
  private killSignal?: NodeJS.Signals;
  private earlyExit?: number | null;
  private closes = 0;
  private server?: net.Server;
  private readonly nonce = randomBytes(16).toString('hex');
  /** Connections made to this start's pipe (the broker opens them right before it creates the process). */
  private connections = 0;
  /** The tagged connections, held until the broker says its runtime started ('use'); a start that fails, or is made another
   * way, never feeds, writes to or ends this child's streams through a pipe whose process never ran ('drop'). */
  private pipes: 'hold' | 'use' | 'drop' = 'hold';
  private held: Array<net.Socket | undefined> = [undefined, undefined, undefined];
  /** Its start has been asked of a broker: a terminate under its key is its own from then on (before, its key may still be
   * an earlier runtime's, and the start checks a kill itself before it is asked). */
  private asked = false;
  /** What a spawned child's process handle does: keeps this process's loop alive until its 'close' (unref lets it go). */
  private readonly hold: NodeJS.Timeout;
  /** Settles when the pipe server listens (true) or cannot (false). */
  private readonly listened: Promise<boolean>;
  /** The child Node's spawn started instead, when the starter could not make this start (fallBack). */
  private real?: ChildProcessWithoutNullStreams;
  private readonly options: StartOptions;
  private readonly requiredBroker: boolean;
  /** Started by Node's spawn because the starter could not make it (startedVia says so with its line). */
  fellBack = false;
  /** Its job kept kill-on-close: Windows refused to take it off (startedVia says so with its line). */
  killOnClose = false;
  /** No broker holds it any more (its broker went and none could take it back): watched and ended by its identity. */
  private unwatched = false;
  private starterListeners: Array<(what: StarterNews) => void> = [];
  /** What became of it the last time its broker went: told at once to a listener that comes after. */
  private starterNews?: StarterNews;
  /** Told each time its broker goes while it runs (startedVia's onStarter: the turn's activity says so): taken back by a new
   * broker ('back'), left to be watched by its identity ('lost'), or found ended when a new broker took it back ('ended'). */
  onStarter(listener: (what: StarterNews) => void) {
    const news = this.starterNews;
    if (news) queueMicrotask(() => { try { listener(news); } catch { /* a line, never a reason to stop */ } });
    if (this.starterListeners.length < 8) this.starterListeners.push(listener);
  }
  private tell(what: StarterNews) {
    this.starterNews = what;
    for (const listener of this.starterListeners) { try { listener(what); } catch { /* a line, never a reason to stop */ } }
  }

  constructor(file: string, args: readonly string[], options: StartOptions, job: StartJob, private readonly jobs: RuntimeJobs = runtimeJobs) {
    super();
    this.spawnfile = file;
    this.spawnargs = [file, ...args];
    this.options = options;
    this.requiredBroker = job.requiredBroker === true;
    this.openCodeProbe = job.openCodeProbe === true;
    this.key = job.key ?? `start:${randomUUID()}`;
    const owned = !!job.key;
    this.started = new Promise((resolve) => { this.settleStart = resolve; });
    for (const s of [this.stdout, this.stderr]) s.once('close', () => { this.closes++; this.maybeClose(); });
    // both pipes ended: the runtime has almost surely exited; if its exit was not told, its handle is asked (witness)
    let ended = 0;
    if (!this.openCodeProbe) for (const s of [this.stdout, this.stderr]) s.onEnded = () => { if (++ended === 2) void this.witness(); };
    // checked as Node checks them, before anything starts
    for (const a of args) if (a.includes('\0')) throw Object.assign(new TypeError('The argument \'args\' must be strings without null bytes.'), { code: 'ERR_INVALID_ARG_VALUE' });
    const env = environmentBlock(options.env ?? process.env);
    const cmd = commandLine(file, args), cwd = options.cwd ?? process.cwd(), pipe = `\\\\.\\pipe\\agentic-os-start-${process.pid}-${randomUUID()}`;
    if (options.signal) {
      const signal = options.signal;
      const onAbort = () => { if (this.kill('SIGTERM')) this.emit('error', Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', cause: signal.reason })); };
      if (signal.aborted) process.nextTick(onAbort); else { signal.addEventListener('abort', onAbort, { once: true }); this.once('close', () => signal.removeEventListener('abort', onAbort)); }
    }
    const server = this.server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true });
    const taken = [false, false, false];
    server.on('connection', (socket) => {
      this.connections++;
      if (this.openCodeProbe) {
        if (this.probeDisconnected) { socket.destroy(); return; }
        this.probeSockets.add(socket);
        socket.once('close', () => this.probeSockets.delete(socket));
      }
      socket.on('error', () => undefined);
      void readExactly(socket, 33, TAG_MS, this.openCodeProbe).then((head) => {
        const index = head ? head[32]! - 48 : -1;
        // only the broker knows the tag: a connection without it is closed unread, and nothing is ever written to it
        if (!head || index < 0 || index > 2 || taken[index] || !timingSafeEqual(head.subarray(0, 32), Buffer.from(this.nonce, 'ascii'))) { socket.destroy(); return; }
        taken[index] = true;
        if (this.pipes === 'use') this.connect(index, socket); else if (this.pipes === 'hold') this.held[index] = socket; else socket.destroy();
        if (taken.every(Boolean)) server.close();
      });
    });
    this.listened = new Promise<boolean>((resolve) => { server.once('listening', () => resolve(true)); server.once('error', () => resolve(false)); });
    server.on('error', () => undefined);
    server.unref();
    server.listen(pipe);
    this.hold = setInterval(() => undefined, 2 ** 30);
    const beginning = this.begin(file, args, { app: file, expected: realPath(job.executable), cmd, env, cwd, pipe, nonce: this.nonce, hide: options.windowsHide !== false, ...(job.openCodeProbe ? { openCodeProbe: true as const } : {}) }, owned, job);
    if (this.openCodeProbe) this.openCodeProbeStart = beginning;
  }

  /** Only probe transports can be discarded independently of the exact, still-owned job. */
  private openCodeProbe = false;
  private probeDisconnected = false;
  private probeSockets = new Set<net.Socket>();
  openCodeProbeStart?: Promise<StartReply>;
  disconnectOpenCodeProbe() {
    if (!this.openCodeProbe || this.probeDisconnected) return;
    this.probeDisconnected = true;
    this.jobs.offExit(this.key, this.exitListener);
    this.server?.close();
    this.decide(false);
    for (const socket of this.probeSockets) socket.destroy();
    this.stdin.fail(); this.stdin.destroy(); this.stdout.finish(); this.stderr.finish();
    clearInterval(this.hold);
  }

  private readonly exitListener = (code: number) => this.exited(code);
  /** A pipe of a runtime that started: its stream from now on. One of a runtime that has already exited still delivers what
   * it wrote, and its end; one whose stream was given up is closed. */
  private connect(index: number, socket: net.Socket) {
    const out = index === 1 ? this.stdout : this.stderr;
    if (index === 0) { if (this.stdin.destroyed) socket.destroy(); else this.stdin.attach(socket); }
    else if (out.finished) socket.destroy(); else out.attach(socket);
  }
  /** The start is decided: its held pipes become its streams (started), or are closed unread and unwritten. */
  private decide(started: boolean) {
    this.pipes = started ? 'use' : 'drop';
    const held = this.held; this.held = [undefined, undefined, undefined];
    held.forEach((socket, index) => { if (socket) { if (started) this.connect(index, socket); else socket.destroy(); } });
  }
  private async begin(file: string, args: readonly string[], request: Parameters<RuntimeJobs['startRuntime']>[1], owned: boolean, { bindProbeBroker, beforeProbeDispatch }: StartJob) {
    // The isolation helper already permits only one probe. It has no waiter in the normal starter queue.
    const openCodeProbeDeadline = this.openCodeProbe ? performance.now() + OPEN_CODE_PROBE_START_MS : undefined;
    const cancelled = () => this.probeDisconnected || !!this.killSignal || (openCodeProbeDeadline !== undefined && performance.now() >= openCodeProbeDeadline);
    const release = this.openCodeProbe ? undefined : await slot();
    let reply: StartReply;
    try {
      const listening = await this.listened;
      // the service's process scope may have closed (Quit) while this start waited: then nothing is started
      let open = true; try { assertProcessScopeOpen(); } catch { open = false; }
      // a kill that comes while this start waits for the broker is never followed by a start (cancelled), and what the start
      // goes through when its broker goes is told here (onBroker), whichever broker that is
      reply = cancelled() || !open ? { result: 'cancelled' } : !listening ? { result: 'failed', stage: 'pipe-server', code: -1, retry: true }
        : await this.jobs.startRuntime(this.key, request, this.exitListener, { cancelled, asked: () => { this.asked = true; }, onBroker: (back, ended) => this.broker(back, ended), ...(openCodeProbeDeadline !== undefined ? { openCodeProbeDeadline, bindProbeBroker, beforeProbeDispatch } : {}) });
    } finally { release?.(); }
    if (this.probeDisconnected) { this.jobs.offExit(this.key, this.exitListener); this.settleStart(false); return reply; }
    if (reply.result === 'started') {
      this.identity = reply.identity; this.pid = reply.identity.pid; this.state = 'running';
      if (reply.cleared === false) this.killOnClose = true;
      this.decide(true);
      if (!owned) this.once('close', () => this.jobs.detach(this.key));
      this.emit('spawn');
      this.settleStart(true);
      // a kill that came after its start was asked but before it was answered (its end may have reached the broker first):
      // the runtime is ended now, and its exit reported with that kill's signal
      if (this.killSignal) void this.jobs.terminate(this.key);
      if (this.earlyExit !== undefined) this.exited(this.earlyExit);
      return reply;
    }
    // decided before any process of this start ran (runtime-job.ts retry), or its broker went before it answered and never
    // opened this start's pipe: Node's spawn starts the runtime instead, exactly as it would have without the starter (its
    // job attached after the start, as before), and the turn's activity says so. Never when a process of it may exist.
    this.decide(false);
    if (!this.requiredBroker && reply.result === 'failed' && !this.killSignal && await this.mayStartAnotherWay(reply) && !this.killSignal) { this.fallBack(file, args); return reply; }
    // No usable transport is following this failure. A probe with uncertain startup keeps its exact broker job.
    this.jobs.offExit(this.key, this.exitListener); this.server?.close();
    this.stdin.fail(); this.stdout.finish(); this.stderr.finish();
    this.settleStart(false);
    if (reply.result === 'cancelled') { this.state = 'exited'; this.signalCode = this.killSignal ?? 'SIGTERM'; this.afterExit(); this.emit('exit', null, this.signalCode); this.maybeClose(); return reply; }
    const error = spawnError(file, args, reply);
    this.state = 'exited'; this.exitCode = error.errno ?? -4094;
    this.afterExit();
    this.emit('error', error);
    this.maybeClose();
    return reply;
  }
  /** Whether a failed start may be made another way: nothing of it ran or will (retry), or its broker went (or was ended as
   * stuck) before it answered and had not yet opened this start's pipe, which it does right before it creates the process,
   * so it never made one and, gone, never will. */
  private async mayStartAnotherWay(reply: Extract<StartReply, { result: 'failed' }>): Promise<boolean> {
    if (reply.retry) return true;
    if (reply.stage !== 'broker-lost' && reply.stage !== 'timeout' && reply.stage !== 'stalled') return false;
    await new Promise((resolve) => setTimeout(resolve, CONNECT_GRACE_MS));
    return this.connections === 0;
  }

  /**
   * Node's spawn of the same command, with the same options, standing in for the starter that could not make this start:
   * its pipes feed this child's streams (what was written to stdin meanwhile goes first, in order), and its events are this
   * child's, as Node gives them. It blocks this thread for the process's creation, as every start did before the starter.
   */
  private fallBack(file: string, args: readonly string[]) {
    this.fellBack = true;
    this.jobs.offExit(this.key, this.exitListener); this.server?.close();
    const o = this.options;
    let real: ChildProcessWithoutNullStreams;
    try { real = spawn(file, [...args], { cwd: o.cwd, env: o.env, windowsHide: o.windowsHide !== false, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) {
      this.stdin.fail(); this.stdout.finish(); this.stderr.finish(); this.settleStart(false);
      this.state = 'exited'; this.exitCode = (error as NodeJS.ErrnoException).errno ?? -4094; this.afterExit();
      this.emit('error', error); this.maybeClose(); return;
    }
    this.real = real;
    this.stdin.attach(real.stdin); this.stdout.attach(real.stdout); this.stderr.attach(real.stderr);
    real.on('error', (error) => {
      if (this.state === 'starting') { this.settleStart(false); this.state = 'exited'; this.exitCode = (error as NodeJS.ErrnoException).errno ?? -4094; this.afterExit(); }
      this.emit('error', error); this.maybeClose();
    });
    real.once('exit', (code, signal) => {
      if (this.state === 'exited') return;
      this.state = 'exited'; this.exitCode = code; this.signalCode = signal; this.afterExit();
      this.emit('exit', code, signal); this.maybeClose();
    });
    if (real.pid) { this.pid = real.pid; this.state = 'running'; this.emit('spawn'); this.settleStart(true); }
  }

  /**
   * The exit's second witness: its pipes have both ended, so it has almost surely exited, and its exit event is normally
   * already here. If not within two seconds, the broker reads its exit code from the handle it holds, every two seconds,
   * for at most thirty; a runtime that closed both pipes and runs on is left to its owner's bounded close, as before.
   */
  private async witness() {
    for (let i = 0; i < 15 && this.state === 'running' && !this.real; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000).unref());
      if (this.state !== 'running') return;
      // asked of a broker; one started for this takes it back first when no broker held it, which restores its real code. While
      // none holds it, its identity is looked at beside that (one wait for a broker that cannot start, never two in a row): an
      // end seen that way has no code (second review, B3: reported as null, never as 1)
      const [code, running] = await Promise.all([this.jobs.exitOf(this.key), this.unwatched && this.identity ? stillRunning(this.identity) : Promise.resolve(undefined)]);
      if (this.state !== 'running') return;
      if (code !== undefined) { this.exited(code); return; }
      if (this.unwatched && running === false) { this.exited(null); return; }
    }
  }

  /** Its exit (its exit code; null when it could not be read, as when no broker held it as it ended). Reported once, after
   * the start was. */
  private exited(code: number | null) {
    if (this.state === 'starting') { this.earlyExit = code; return; }
    if (this.state === 'exited') return;
    this.state = 'exited'; this.jobs.offExit(this.key, this.exitListener);
    if (this.killSignal) this.signalCode = this.killSignal; else this.exitCode = code;
    this.afterExit();
    this.emit('exit', this.exitCode, this.signalCode);
    this.maybeClose();
  }
  /** As Node does at a child's exit (its flushStdio, on the next tick): its stdin is destroyed, and each output stream that is
   * still readable and that no 'readable' listener reads is resumed, whatever paused it or took its listener away (a reader
   * that stopped early, as readline's close does), so it runs to its end and 'close' follows. */
  private afterExit() {
    this.stdin.destroy();
    process.nextTick(() => { for (const s of [this.stdout, this.stderr]) if (s.readable && !(s as unknown as { _readableState?: { readableListening?: boolean } })._readableState?.readableListening) s.resume(); });
  }

  /** Its broker went while it ran: taken back by a new one (nothing changes for it; the turn's activity says so), or left
   * to be watched by its identity (orphaned). One that had ended by the time it was taken back (its own job, kill-on-close
   * until it ran, ended it with its broker, or it ended by itself) is said to have ended, never to have kept running (third
   * review, 4). */
  private broker(back: boolean, ended = false) {
    if (back && ended && !this.real) { this.unwatched = false; this.tell('ended'); return; }
    if (this.state !== 'running' || this.real) return;
    if (!back) { this.orphaned(); return; }
    this.unwatched = false;
    this.tell('back');
    // a kill asked of a broker that went before it answered is asked again of the one that took it back (second review)
    if (this.killSignal && this.asked) void this.jobs.terminate(this.key);
  }
  /**
   * No broker could take it back: it runs on with what it started (its lifetime job, held by this service, still ends it
   * when the service exits), without a job this service can read or end. Any later broker takes it back first (a Stop, an
   * exit check or another start brings one up), which restores all of it; until then Stop ends it by its exact identity
   * (creation time and image, never its number alone), and its exit is seen once its pipes have ended and that identity is
   * no longer a live process (witness), with no code.
   */
  private orphaned() {
    if (this.unwatched) return;
    this.unwatched = true;
    this.tell('lost');
    // a Stop asked while no broker held it, whose terminate reached none that holds it: ended by its identity now (third review, 1)
    if (this.killSignal) this.endByIdentity();
    if (!this.openCodeProbe && this.stdout.finished && this.stderr.finished) void this.witness();
  }
  /** Ended by its exact identity, no broker holding it. That check is asked of the service's broker first, as every identity
   * check is (windows-process.ts: it waits for one to start, up to 30 s), and of a one-shot PowerShell when none answers. */
  private endByIdentity() {
    const identity = this.identity;
    if (identity) void inspectWindowsProcess(identity.pid, identity, true).then((seen) => { if (seen.state === 'gone' || seen.state === 'reused') this.exited(null); });
  }

  private maybeClose() {
    if (this.state !== 'exited' || this.closes < 2) return;
    this.closes = -1; // once
    this.server?.close();
    clearInterval(this.hold);
    this.emit('close', this.exitCode, this.signalCode);
  }

  /** As ChildProcess.kill: ends the runtime through the broker (its handle, or before it runs its start is cancelled; with
   * no broker holding it, by its exact identity). kill(0) only asks whether it runs, as Node's does: nothing is sent. */
  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    if (this.real) { const sent = this.real.kill(signal); this.killed = this.real.killed; return sent; }
    if (signal === 0) { if (this.state !== 'running') return false; this.killed = true; return true; }
    if (this.state === 'exited') return false;
    this.killSignal = typeof signal === 'string' ? signal : 'SIGTERM'; this.killed = true;
    // with no broker holding it: asked of a broker, which takes it back first when one can be started (second review, B3), and
    // by its exact identity beside that, so the end does not wait for the take-back (the identity check itself is asked of
    // the service's broker first: endByIdentity)
    if (this.unwatched && this.identity) { void this.jobs.terminate(this.key); this.endByIdentity(); }
    else if (this.asked) void this.jobs.terminate(this.key);
    return true;
  }
  ref() { this.hold.ref(); }
  unref() { this.hold.unref(); }
}

/**
 * The one place a managed runtime's process is started. With the starter on (STARTER_SWITCH) and the runtime among the ones
 * shown to work through it (STARTER), on Windows, for a direct executable (never a shell) that the broker can serve, the
 * broker starts it (StartedChild); otherwise Node's spawn, exactly as before. Returned as the spawned child its adapter
 * already handles.
 */
export function spawnRuntime(runtime: StarterRuntime | undefined, sp: { file: string; argv: string[]; shell: boolean }, options: StartOptions, job: StartJob | undefined, jobs: RuntimeJobs = runtimeJobs): ChildProcessWithoutNullStreams {
  if (usesStarter(runtime, sp, jobs)) return new StartedChild(sp.file, sp.argv, options, job ?? { executable: sp.file }, jobs) as unknown as ChildProcessWithoutNullStreams;
  if (runtime === 'opencode') throw new Error('OpenCode requires the Windows runtime starter; it was not started outside job custody.');
  return spawn(sp.file, sp.argv, { cwd: options.cwd, env: options.env, windowsHide: options.windowsHide !== false, shell: sp.shell, stdio: ['pipe', 'pipe', 'pipe'], ...(options.signal ? { signal: options.signal } : {}) });
}
// jobs is kept for the callers' sake: a broker that stopped, or could not start, is no longer a reason to go around the
// starter (2026-11-13 follow-up): the start asks for the broker, a new one comes up, and one that cannot start hands the
// start to Node's spawn with a line in the turn's activity (StartedChild.fallBack)
export function usesStarter(runtime: StarterRuntime | undefined, sp: { file: string; shell: boolean }, _jobs: RuntimeJobs = runtimeJobs): boolean {
  return process.platform === 'win32' && !!runtime && starterOn() && starterPreferred() && STARTER.has(runtime) && !sp.shell && path.win32.isAbsolute(sp.file) && /\.exe$/i.test(sp.file);
}
export const OPEN_CODE_PROBE_START_MS = 60_000;

/** How a child was started, for its turn's stage record and activity (contract.ts RuntimeStart): by the starter (and who is
 * told when its broker goes while it runs), or by Node's spawn (and why, when the starter could not make it). */
export function startedVia(child: object): RuntimeStart {
  if (!(child instanceof StartedChild)) return { via: 'spawn' };
  if (child.fellBack) return { via: 'spawn', note: SPAWN_FALLBACK_LINE };
  return { via: 'starter', ...(child.killOnClose ? { note: KILL_ON_CLOSE_LINE } : {}), onStarter: (listener) => child.onStarter(listener) };
}
/** The broker's start of a child, still deciding: undefined for a spawned child (its pid is there at once). */
export function startOf(child: object): Promise<boolean> | undefined { return child instanceof StartedChild && child.pid === undefined ? child.started : undefined; }
export function isStartedChild(child: object): child is StartedChild { return child instanceof StartedChild; }
