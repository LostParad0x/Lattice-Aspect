import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { spawnArgs, type ResolvedBinary } from '../../providers/common.js';
import { runtimeEnvironment } from './runtime-environment.js';
import { assertProcessScopeOpen } from '../../lib/process-scope.js';
import { coded } from '../../lib/http.js';
import { ownedProcess, type ProcessOwnership } from './owned-process.js';
import type { OwnedProcessIdentity, RuntimeTree } from '../../../shared/unified.js';
import { beforeRuntime, type RuntimeStart } from './contract.js';
import { RuntimeJobs } from './runtime-job.js';
import { spawnRuntime, type StarterRuntime, type StartJob } from './runtime-starter.js';
import { RedactedStderrLines, STDERR_LINE_LIMIT } from './runtime-stderr.js';

/** Who owns a transport's process: its jobs broker, and the runtime it is (which decides how it is started: runtime-starter.ts). */
export type RpcOwnership = Pick<ProcessOwnership, 'jobs' | 'discoveryOnly'> & Pick<StartJob, 'openCodeProbe' | 'bindProbeBroker' | 'beforeProbeDispatch'> & { runtime?: StarterRuntime; endProgramAfterRootExit?: boolean; normalProgramCleanup?: () => boolean;
  /** Safe launch facts for a Codex failure before it has accepted any input. */
  codexStartup?: { mode: string; container: boolean; executable: string; isBeforeInput: () => boolean };
  /** Removes values this managed turn supplied before a completed stderr line is retained or capped. */
  stderrScrub?: (line: string) => string };

/** The runtime's own words for a structured refusal, one bounded line with token-like values removed (2026-11-07,
 * docs/DECISIONS.md "A refusal keeps the runtime's words"): "(-32603)" alone left a thread/start refusal undiagnosable
 * for a day, while its message named the failing helper. A configuration error can quote the user's configuration, so
 * anything shaped like a key, token or long identifier is replaced before the words are kept. */
export const REFUSAL_EXCERPT_LIMIT = 240;
export function refusalExcerpt(runtimeMessage: unknown): string {
  if (typeof runtimeMessage !== 'string') return '';
  const line = runtimeMessage.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim()
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization|bearer|credential)s?\b(\s*[:=]\s*)\S+/gi, '$1$2[removed]')
    .replace(/[A-Za-z0-9_-]{20,}/g, '[removed]');
  return line.length > REFUSAL_EXCERPT_LIMIT ? `${line.slice(0, REFUSAL_EXCERPT_LIMIT - 1)}…` : line;
}

export class RpcRequestRefused extends Error {
  readonly code = 'PROVIDER_REFUSED';
  /** Classified from the runtime's message: Codex 0.160.0 saves no rollout until a thread's first turn. */
  readonly reason?: 'no-saved-thread';
  constructor(readonly method: string, code: number, runtimeMessage?: string) {
    const excerpt = refusalExcerpt(runtimeMessage);
    super(`Provider explicitly rejected ${method} (${code})${excerpt ? `: ${excerpt}` : '.'}`);
    if (code === -32600 && typeof runtimeMessage === 'string' && /^(thread not loaded|no rollout found)\b/i.test(runtimeMessage)) this.reason = 'no-saved-thread';
  }
}

/** Bounded bidirectional JSONL transport. Never joins or terminates the shared desktop daemon. */
export class JsonRpcProcess {
  readonly generation: string;
  readonly child: ChildProcessWithoutNullStreams;
  onMessage?: (message: any) => void;
  onClose?: (error: Error) => void;
  /** Each completed, redacted stderr line, for an adapter that looks for one exact shape in it. */
  onStderrLine?: (line: string) => void;
  private pending = new Map<number, { method: string; resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; accept?: (value: any) => void }>();
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private ended = false;
  private readonly owned?: ReturnType<typeof ownedProcess>;
  private closePromise?: Promise<void>;
  private readonly onData = (chunk: Buffer) => this.read(chunk);
  private readonly onInputError = () => this.fail(this.startupFailure('Runtime input disconnected.'));
  private readonly onProcessError = () => { this.stderrLines.finish(); this.fail(this.startupFailure('Runtime process failed to start.')); };
  private readonly stderrLines: RedactedStderrLines;
  private readonly startupStderr: string[] = [];
  get exited(): Promise<void> { return this.owned?.exited ?? Promise.resolve(); }
  cleanupCause() { return this.owned?.cleanupCause() ?? 'unknown'; }

  /** ownership: attach this runtime generation to its own Windows job before the first request (runtime-job.ts); its
   * runtime, with the service's own broker, may be started by that broker, in that job from creation (runtime-starter.ts). */
  constructor(bin: ResolvedBinary, cwd: string, args = ['app-server', '--listen', 'stdio://'], env?: NodeJS.ProcessEnv, generation: string = randomUUID(), custodyActionId?: string, private readonly ownership?: RpcOwnership) {
    this.generation = generation;
    const sp = beforeRuntime(() => { assertProcessScopeOpen(); return spawnArgs(bin, args); });
    const jobsCandidate = ownership?.jobs as Partial<RuntimeJobs> | undefined;
    const broker = ownership?.jobs instanceof RuntimeJobs
      ? ownership.jobs
      : (typeof jobsCandidate?.startRuntime === 'function'
        && typeof jobsCandidate?.terminate === 'function'
        && typeof jobsCandidate?.exitOf === 'function'
        && typeof jobsCandidate?.offExit === 'function')
        ? (ownership!.jobs as unknown as RuntimeJobs)
        : undefined;
    this.child = beforeRuntime(() => spawnRuntime(broker ? ownership?.runtime : undefined, sp, { cwd, env: env ?? runtimeEnvironment(process.env) }, { key: generation, executable: sp.file, ...(ownership?.runtime === 'opencode' ? { requiredBroker: true } : {}), ...(ownership?.openCodeProbe ? { openCodeProbe: true as const, bindProbeBroker: ownership.bindProbeBroker, beforeProbeDispatch: ownership.beforeProbeDispatch } : {}) }, broker));
    if (ownership?.openCodeProbe) this.child.once('exit', () => this.fail(new Error('OpenCode safety check root exited.')));
    else this.owned = ownedProcess(this.child, undefined, custodyActionId, ownership && !sp.shell ? {
      jobs: ownership.jobs, key: generation, executable: sp.file,
      ...(ownership.runtime === 'codex' && ownership.discoveryOnly && custodyActionId === undefined ? { discoveryOnly: true } : {}),
      ...(ownership.endProgramAfterRootExit ? { endProgramAfterRootExit: true, ...(ownership.normalProgramCleanup ? { normalProgramCleanup: ownership.normalProgramCleanup } : {}) } : {}),
    } : undefined);
    this.stderrLines = new RedactedStderrLines((line) => {
      this.onStderrLine?.(line);
      if (this.codexBeforeInput()) { this.startupStderr.push(line); if (this.startupStderr.length > 3) this.startupStderr.shift(); }
    }, ownership?.runtime === 'codex' ? 160 : STDERR_LINE_LIMIT, undefined, ownership?.stderrScrub);
    this.child.once('close', (code) => {
      this.stderrLines.finish();
      const codexStarting = this.codexBeforeInput() && [...this.pending.values()].some(request => request.method === 'initialize');
      const codexPreparing = this.codexBeforeInput() && !codexStarting;
      this.fail(codexStarting ? this.startupFailure(`Codex stopped before it finished starting${Number.isInteger(code) ? ` (exit code ${code})` : ''}.`) : codexPreparing ? this.startupFailure(`Codex stopped before it accepted your message${Number.isInteger(code) ? ` (exit code ${code})` : ''}.`) : new Error('Runtime connection closed; unacknowledged actions have unknown outcomes.'));
      this.child.off('error', this.onProcessError); this.child.stdin.off('error', this.onInputError);
    });
    this.child.on('error', this.onProcessError);
    this.child.stdin.on('error', this.onInputError);
    // Do not persist raw stderr. The assembler withholds incomplete records, redacts a completed record before slicing it,
    // and only Codex's bounded early-start tail is retained for a failure before input.
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => this.stderrLines.write(chunk));
    this.child.stdout.on('data', this.onData);
  }
  identify(record?: (identity: OwnedProcessIdentity, start?: RuntimeStart) => void) { return this.owned?.identify(record) ?? Promise.resolve(); }
  currentIdentity(): OwnedProcessIdentity | undefined { return this.owned?.currentIdentity(); }
  endOwned() { return this.owned?.end() ?? Promise.reject(new Error('The probe job must be ended by its custody owner.')); }
  own() { return this.owned?.own() ?? Promise.resolve(); }
  tree(): RuntimeTree | undefined { return this.owned?.tree(); }
  confirmedJobEnd(): boolean { return this.owned?.confirmedJobEnd() === true; }
  endMember(member: { pid: number; createdAt: string; executable: string }, helperOnly: boolean) { return this.owned?.endMember(member, helperOnly) ?? Promise.resolve('detached' as const); }

  request(method: string, params: unknown, timeoutMs = 30_000, beforeWrite?: () => void, accept?: (value: any) => void): Promise<any> {
    if (this.ended) return Promise.reject(coded('Runtime is disconnected; request was not submitted', 'NOT_SUBMITTED'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(coded(`${method}: acknowledgement not observed; do not resend automatically.`, 'UNKNOWN')), timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer, accept });
      this.write({ id, method, params }, beforeWrite).catch((error) => { clearTimeout(timer); this.pending.delete(id); reject(error); });
    });
  }

  async write(message: object, beforeWrite?: () => void): Promise<void> {
    if (this.ended) throw coded('Runtime is disconnected; request was not submitted', 'NOT_SUBMITTED');
    const bytes = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(bytes) > 2_000_000 || this.child.stdin.writableLength > 2_000_000) throw coded('Runtime input backpressure limit reached; request was not submitted', 'NOT_SUBMITTED');
    beforeWrite?.();
    await new Promise<void>((resolve, reject) => this.child.stdin.write(bytes, (error) => error ? reject(this.codexBeforeInput() ? this.startupFailure('Runtime input disconnected.') : error) : resolve()));
  }

  private read(chunk: Buffer): void {
    if (this.ended) return;
    if (this.buffer.length + chunk.length > 4_000_000) { this.fail(coded('Runtime stream exceeded the bounded frame limit.', 'FRAME_TOO_LARGE')); return; }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (let end; (end = this.buffer.indexOf(10)) >= 0;) {
      const line = this.buffer.subarray(0, end).toString('utf8');
      this.buffer = this.buffer.subarray(end + 1);
      if (!line.trim()) continue;
      let message: any;
      try { message = JSON.parse(line); } catch { this.fail(new Error('Runtime sent malformed JSON; stream coverage is incomplete.')); return; }
      if (message && typeof message.id === 'number' && !message.method && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id)!;
        this.pending.delete(message.id); clearTimeout(pending.timer);
        if (message.error) {
          if ('result' in message || !Number.isInteger(message.error.code) || typeof message.error.message !== 'string') pending.reject(coded('Malformed runtime rejection; request outcome is unknown.', 'UNKNOWN'));
          else pending.reject(new RpcRequestRefused(pending.method, message.error.code, message.error.message));
        }
        else {
          // A following notification can share this exact pipe chunk. Publish native identity before reading it,
          // rather than waiting for the request promise's microtask to run after the whole chunk.
          try { pending.accept?.(message.result); pending.resolve(message.result); }
          catch (error) { pending.reject(error as Error); this.fail(new Error('Runtime acknowledgement could not be recorded.')); return; }
        }
      } else {
        try { this.onMessage?.(message); } catch { this.fail(new Error('Runtime event could not be recorded; connection stopped.')); return; }
      }
    }
  }

  /** Fails the transport immediately with an external custody/broker error (never retries pending RPCs). */
  abortWithError(error: Error): void {
    this.fail(error);
  }

  private fail(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.buffer = Buffer.alloc(0);
    this.child.stdout.off('data', this.onData);
    this.child.stdout.resume(); // Drain without accumulating provider output in application memory.
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    try { this.onClose?.(error); } finally { void this.close().catch(() => undefined); }
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = (this.owned?.close() ?? Promise.resolve()).catch(error => { this.closePromise = undefined; throw error; });
      this.fail(new Error('Runtime transport closed by its owner.'));
    }
    return this.closePromise;
  }

  private startupFailure(summary: string): Error {
    if (!this.codexBeforeInput()) return new Error(summary);
    const launch = this.ownership?.codexStartup;
    const context = launch ? ` Started as ${launch.mode}; AppContainer ${launch.container ? 'on' : 'off'}; executable ${launch.executable}.` : '';
    const stderr = this.startupStderr.length ? ` Codex wrote before exit: ${this.startupStderr.join(' ').slice(0, 480)}` : '';
    return new Error(`${summary}${context}${stderr} It did not receive your message.`);
  }

  private codexBeforeInput(): boolean { return this.ownership?.runtime === 'codex' && this.ownership.codexStartup?.isBeforeInput() === true; }
}
