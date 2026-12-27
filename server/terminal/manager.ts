import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type * as NodePty from 'node-pty';
import type { IPty } from 'node-pty';
import { writeJsonAtomic } from '../store.js';
import { newId, nowIso } from '../lib/ids.js';
import { coded } from '../lib/http.js';
import { assertProcessScopeOpen } from '../lib/process-scope.js';
import { whereArgs } from '../providers/common.js';
import type { FileService } from '../files/service.js';
import { runtimeJobs, type RuntimeJobs } from '../agents/managed/runtime-job.js';
import type { TerminalHostRoutingMode } from '../../shared/native-architecture-contracts.js';
import { canonicalDir, isHostProcessAlive } from '../runtime-host/host-descriptor.js';
import type { SupervisedTerminalHostClient, TerminalEventCallbacks } from './terminal-host-client.js';
import { buildTerminalShellEnv } from './terminal-host-protocol.js';

/**
 * Real PowerShell sessions for the Terminal panel. A session is created only by an explicit "New session" (never by
 * opening, restoring or importing a layout), in a project folder the Explorer can show, and belongs to this service,
 * not to a view: views attach and detach as panels move, so docking, tabbing, popping out or closing a panel never
 * starts a second process or ends the first. "End session" ends it. The service's Quit ends the sessions it started
 * (only those), and after a restart a previous session shows as ended: a process never silently survives or resumes.
 *
 * A job per session (Herdr H5, the owner 2026-11-07, superseding the taskkill decision of the spatial workspace; pattern after
 * herdr-core ad23942, Apache-2.0, design only). Right after the shell starts, the service's job broker
 * (server/agents/managed/runtime-job.ts, own-terminal) attaches a Windows job to it, so everything the shell starts
 * afterwards is a member, including a process whose parent has exited (which a walk by parent PID cannot find), and what
 * the shell started before the attach is adopted by parent chain. End session and Quit end the whole job in one call
 * (TerminateJobObject), never by image name. Only verified members are ended: the shell (its exact image, started by
 * this service, attached by its own handle), what it starts afterwards, and its descendants adopted at the attach by
 * parent chain and creation time; never a process outside the session's job. Without a job (no broker, or Windows
 * refused the attach) End and Quit close the session's pseudoconsole directly (closeConsole), which ends the shell and the
 * processes attached to its console; the old tree end by parent PID (taskkill /T) is gone, since a parent PID alone does
 * not identify a process, and so is node-pty's own kill(), which ended console processes by their numbers (closeConsole
 * says why). No process is ever ended here by a number.
 *
 * Approved by the owner (2026-11-07): "Processes owned by a Terminal session terminate when that session ends or Agentic OS
 * quits, unless explicitly detached or broken away." The panel says so where it explains itself and in End session.
 *
 * Kill-on-close, unlike runtime jobs. A runtime's job deliberately has none, so a runtime keeps its normal behaviour if
 * Agentic OS stops. A terminal session is the opposite by design: it belongs to this service and must never outlive it.
 * With kill-on-close the broker's handle is the session's lifeline: when the service stops without Quit (a crash, a
 * forced end), the broker's input closes, it exits, Windows closes the handle and ends the tree. The cost: a program the
 * user started from the panel (an editor window, a dev server) ends with the session, at End session and at Quit, unless
 * it explicitly asks to break away from its job (BREAKAWAY_OK stays allowed). A shell that exits by itself is let go
 * without ending what it started (release: kill-on-close cleared, then the handle closed), as before jobs, and its console
 * is released as before.
 *
 * One call into the terminal backend at a time (the lost test worker, 2026-11-24). node-pty 1.1.0's native layer keeps every
 * console in one process-wide list, which each shell's exit thread changes when its shell ends, and which spawn, resize and
 * closing a console read or change from this thread, all with no lock (upstream microsoft/node-pty issue 921, fixed in
 * 1.2.0-beta.13 by fa83ecfc; 1.1.0 is the latest stable). Two shells that end at the same moment, or one call here while a
 * shell's exit thread takes its console off the list, can read an entry the other has just moved and end the whole process
 * with an access violation: the service, or a test worker. Quit ended every session at once, so its shells' exit threads
 * met. So the ends this manager makes (End session, Quit) run one after another, each holding the backend until node-pty has
 * reported its shell's exit natively (which it does only after that thread has taken the console off the list), and spawn,
 * resize and closing a console wait their turn behind them. A shell that ends by itself while another call runs is not
 * covered here: that needs node-pty 1.2.0 or node-pty in a process of its own.
 *
 * Output to a slow view is bounded (Herdr H5; pattern after herdr-core's 4 MiB rule): a view whose socket holds more than
 * TERMINAL_LIMITS.backlogBytes stops receiving output, and once it has drained it gets a fresh paint of the scrollback
 * (init) instead of the backlog. A stalled view over the remote door never grows the service's memory past the bound.
 */

export const TERMINAL_LIMITS = { scrollbackChars: 512 * 1024, inputChars: 64 * 1024, records: 100, live: 24, backlogBytes: 4 * 1024 * 1024 } as const;
/** How long End session or Quit waits for the job to be attached before closing the console directly instead. */
const JOB_WAIT_MS = 5000;
/** How long one end holds the terminal backend for node-pty to report its shell's exit before the next call goes ahead. */
const NATIVE_EXIT_WAIT_MS = 3000;

export type TerminalEndReason = 'exited' | 'ended' | 'service-stopped' | 'service-restart' | 'failed';

export interface TerminalRecord {
  id: string;
  rootId: string;
  /** The folder relative to its root, and as shown to the user. */
  cwdRel: string;
  cwd: string;
  shell: string;
  title: string;
  createdAt: string;
  pid?: number;
  endedAt?: string;
  exitCode?: number;
  endedReason?: TerminalEndReason;
  live: boolean;
  /** True when this session is hosted in the out-of-process `lattice-terminal-host` (eligible for detach-restart reattach). */
  hosted?: boolean;
}

export interface TerminalClient {
  id: string;
  send(msg: TerminalServerMessage): void;
  /** Bytes the view's connection still holds unsent (a WebSocket's bufferedAmount). Without it the view is never held back. */
  buffered?(): number;
}

/** What the manager uses of the job broker (runtime-job.ts); null in a test that runs without one. */
export type TerminalJobs = Pick<RuntimeJobs, 'ownTerminal' | 'endJob' | 'detach' | 'release'>;

/** Strictly sanitized host routing summary safe for status endpoints (no raw PIDs, pipe names, tokens, or unredacted stderr). */
export interface TerminalHostRoutingSummary {
  readonly active: boolean;
  readonly routing: TerminalHostRoutingMode;
  readonly liveSessionCount: number;
  readonly hostCrashCount: number;
  readonly existingSessionsFailedOnCrash: number;
  readonly newSessionsFallbackActive: boolean;
  readonly lastNativeExitObserved?: boolean;
  readonly survivesServiceRestart?: boolean;
  readonly reattachedSessionCount?: number;
}

export type TerminalServerMessage =
  | { t: 'init'; record: TerminalRecord; scrollback: string; controller: boolean }
  | { t: 'out'; d: string }
  | { t: 'exit'; record: TerminalRecord }
  | { t: 'control'; controller: boolean }
  | { t: 'error'; message: string };

interface Live {
  record: TerminalRecord;
  /** Present for in-process node-pty sessions; undefined when routed through SupervisedTerminalHostClient. */
  pty?: IPty;
  /** Present for sessions routed through the supervised out-of-process terminal host. */
  hostClient?: SupervisedTerminalHostClient;
  /** Session event callbacks registered on hostClient, removed on exit. */
  hostCallbacks?: TerminalEventCallbacks;
  buffer: string;
  clients: Map<string, TerminalClient>;
  /** The view whose size the session follows (the one the user last typed in or focused). */
  controller?: string;
  pending: string;
  flush?: NodeJS.Timeout;
  cols: number;
  rows: number;
  /** Its console was closed by End session or Quit (no job, or its end refused); otherwise it is closed when the shell exits. */
  closed?: boolean;
  /** End session or Quit asked for it. */
  ending?: boolean;
  /** In-flight teardown promise so stop() waits for an end() already underway. */
  endPromise?: Promise<void>;
  /** The session's job (runtime-job.ts, own-terminal): resolves true once attached, false when it could not be. */
  job: Promise<boolean>;
  jobKey: string;
  /** Settles once node-pty has reported the shell's exit from its native exit thread (watchNativeExit), or at its exit event. */
  nativeExit: Promise<void>;
  /** Views held back because their connection holds more than the bound; each gets a fresh paint once drained. */
  stale: Set<string>;
  repaint?: NodeJS.Timeout;
}

type PtyModule = typeof NodePty;

/**
 * Closes a session's pseudoconsole directly (node-pty 1.1.0's ConPTY agent): its input, the console itself
 * (ClosePseudoConsole, which uses no process number) and the worker draining its output. Closing the console ends the shell
 * and what is attached to it (measured 2026-11-23: node-pty saw the shell exit about 75 ms after, and a program the shell
 * ran in the foreground was gone with it), and after a shell's own exit it releases what node-pty still holds.
 *
 * node-pty's own kill() is never used (open fault 2, 2026-11-23). It starts a helper that lists the console's processes and
 * ends each by its number; when the helper fails because the shell has gone ("AttachConsole failed"), it ends the shell's
 * number five seconds later (measured 4.9 s after the shell's exit), whatever process holds that number by then. Returns
 * false, ending nothing, when this node-pty does not have that shape (a test pins it): an end by number is never the fallback.
 */
function closeConsole(p: IPty): boolean {
  const agent = (p as unknown as { _agent?: { _ptyNative?: { kill(pty: number, useDll: boolean): void }; _pty?: number; _useConpty?: boolean; _useConptyDll?: boolean; _inSocket?: { destroy(): void }; _conoutSocketWorker?: { dispose(): void } } })._agent;
  if (!(agent?._useConpty && agent._ptyNative && typeof agent._pty === 'number' && agent._conoutSocketWorker)) return false;
  try {
    agent._inSocket?.destroy();
  } catch {
    // already closed
  }
  try {
    agent._ptyNative.kill(agent._pty, !!agent._useConptyDll);
  } catch {
    // already closed
  }
  try {
    agent._conoutSocketWorker.dispose();
  } catch {
    // already disposed
  }
  return true;
}

/**
 * Calls done once node-pty has reported the shell's exit from its native exit thread: node-pty 1.1.0 calls the agent's
 * _$onProcessExit (looked up on the agent at the time of the call) only after that thread has taken the console off its list
 * (the header: one call at a time). A pty without that shape is left to its exit event, which comes later still. Set right
 * after the spawn, in the same turn, before node-pty can deliver an exit.
 */
function watchNativeExit(p: IPty, done: () => void): void {
  const agent = (p as unknown as { _agent?: { _$onProcessExit?: (code: number) => unknown } })._agent;
  const reported = agent?._$onProcessExit;
  if (!agent || typeof reported !== 'function') return;
  agent._$onProcessExit = function (this: unknown, code: number) {
    try {
      return reported.call(this, code);
    } finally {
      done();
    }
  };
}

/** Waits for p, or ms at most. */
async function settle(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p.then(() => undefined, () => undefined), new Promise<void>((r) => (timer = setTimeout(r, ms)))]).finally(() => clearTimeout(timer));
}

export class TerminalManager {
  private readonly file: string;
  private records: TerminalRecord[] = [];
  private readonly live = new Map<string, Live>();
  private ptyModule?: PtyModule;
  private loadError?: string;
  private stopping = false;
  private readonly jobs: TerminalJobs | null;
  private subscribedHost?: SupervisedTerminalHostClient;
  private unsubHostLost?: () => void;
  private hostCrashCount = 0;
  private existingSessionsFailedOnCrash = 0;
  private newSessionsFallbackActive = false;
  private lastNativeExitObserved?: boolean;
  private reattachedSessionCount = 0;
  private readonly pendingRestartIds = new Set<string>();
  /** The terminal backend's calls and this manager's ends, one at a time (the header: one call into the backend at a time). */
  private gate: Promise<void> = Promise.resolve();

  /** Runs work once everything queued before it has settled; the queue goes on whatever work does. */
  private serial<T>(work: () => T | Promise<T>): Promise<T> {
    const run = this.gate.then(work);
    this.gate = run.then(() => undefined, () => undefined);
    return run;
  }

  /** jobs and ptyModule are test seams: by default the service's own job broker and node-pty. */
  constructor(private readonly deps: {
    dataDir: string;
    files: FileService;
    jobs?: TerminalJobs | null;
    ptyModule?: PtyModule;
    terminalHost?: SupervisedTerminalHostClient | (() => SupervisedTerminalHostClient | undefined);
    expectHostReattach?: boolean;
  }) {
    this.jobs = deps.jobs === undefined ? runtimeJobs : deps.jobs;
    if (deps.ptyModule) this.ptyModule = deps.ptyModule;
    this.file = path.join(deps.dataDir, 'terminals', 'sessions.json');
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw?.sessions)) this.records = (raw.sessions as TerminalRecord[]).filter((r) => r && typeof r.id === 'string').slice(0, TERMINAL_LIMITS.records);
    } catch {
      this.records = [];
    }
    // Non-hosted sessions never survive a service restart; previously-hosted sessions wait for
    // `reattachHostedSessions()` when `expectHostReattach` is set so live PTYs can be reclaimed cleanly.
    let changed = false;
    for (const r of this.records) {
      r.live = false;
      if (!r.endedAt) {
        if (deps.expectHostReattach && r.hosted === true) {
          this.pendingRestartIds.add(r.id);
        } else {
          r.endedAt = nowIso();
          r.endedReason = 'service-restart';
          changed = true;
        }
      }
    }
    if (changed) this.save();
    this.syncHostSubscription();
  }

  private resolveTerminalHost(): SupervisedTerminalHostClient | undefined {
    const raw = this.deps.terminalHost;
    return typeof raw === 'function' ? raw() : raw;
  }

  private syncHostSubscription(): SupervisedTerminalHostClient | undefined {
    const host = this.resolveTerminalHost();
    if (host !== this.subscribedHost) {
      this.unsubHostLost?.();
      this.unsubHostLost = undefined;
      this.subscribedHost = host;
      if (host && typeof host.onHostLost === 'function') {
        this.unsubHostLost = host.onHostLost(() => this.handleHostLost(host));
      }
    }
    return host;
  }

  private isHostActive(host: SupervisedTerminalHostClient | undefined): host is SupervisedTerminalHostClient {
    if (!host) return false;
    const tel = host.getTelemetry();
    if (tel.backend !== 'terminal-host') return false;
    if (typeof host.isConnected === 'function') return host.isConnected();
    return typeof host.isHostAlive === 'function' ? host.isHostAlive() : true;
  }

  private activeTerminalHost(): SupervisedTerminalHostClient | undefined {
    const host = this.syncHostSubscription();
    return this.isHostActive(host) ? host : undefined;
  }

  private handleHostLost(host: SupervisedTerminalHostClient): void {
    const unexpected = !this.stopping;
    if (unexpected) {
      this.hostCrashCount += 1;
      this.newSessionsFallbackActive = true;
    }
    let failedOnCrash = 0;
    for (const live of [...this.live.values()]) {
      if (live.hostClient !== host) continue;
      live.closed = true;
      const reason: TerminalEndReason = this.stopping ? 'service-stopped' : live.record.endedReason === 'ended' ? 'ended' : 'failed';
      const wasLive = this.live.has(live.record.id);
      this.exited(live, -1, reason);
      if (unexpected && wasLive && reason === 'failed') {
        const rec = this.records.find((x) => x.id === live.record.id);
        if (rec?.endedReason === 'failed') failedOnCrash += 1;
      }
    }
    if (failedOnCrash > 0) {
      this.existingSessionsFailedOnCrash += failedOnCrash;
    }
  }

  /** Strictly sanitized summary of live terminal-host routing: no raw PIDs, pipe names, tokens, or unredacted stderr. */
  hostRoutingSummary(): TerminalHostRoutingSummary {
    const host = this.syncHostSubscription();
    let hostLiveCount = 0;
    for (const live of this.live.values()) {
      if (live.hostClient) hostLiveCount += 1;
    }
    const telemetry = {
      hostCrashCount: this.hostCrashCount,
      existingSessionsFailedOnCrash: this.existingSessionsFailedOnCrash,
      ...(this.lastNativeExitObserved !== undefined ? { lastNativeExitObserved: this.lastNativeExitObserved } : {}),
      ...(host && this.isHostActive(host) && host.getTelemetry().survivesServiceRestart ? { survivesServiceRestart: true } : {}),
      ...(this.reattachedSessionCount > 0 ? { reattachedSessionCount: this.reattachedSessionCount } : {}),
    };
    if (!host) {
      return { active: false, routing: 'off', liveSessionCount: hostLiveCount, newSessionsFallbackActive: this.newSessionsFallbackActive, ...telemetry };
    }
    if (this.isHostActive(host)) {
      return { active: true, routing: 'live-pty-host', liveSessionCount: hostLiveCount, newSessionsFallbackActive: false, ...telemetry };
    }
    return { active: false, routing: 'fallback', liveSessionCount: hostLiveCount, newSessionsFallbackActive: true, ...telemetry };
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file, { schemaVersion: 1, sessions: this.records.slice(0, TERMINAL_LIMITS.records) });
    } catch (err) {
      console.error('[terminal] could not save the session list:', (err as Error).message);
    }
  }

  private async pty(): Promise<PtyModule> {
    if (this.ptyModule) return this.ptyModule;
    if (this.loadError) throw coded(this.loadError, 'UNAVAILABLE');
    try {
      const mod = (await import('node-pty')) as PtyModule & { default?: PtyModule };
      this.ptyModule = mod.default ?? mod;
      return this.ptyModule;
    } catch (err) {
      this.loadError = `The terminal backend (node-pty) could not load: ${(err as Error).message}`;
      throw coded(this.loadError, 'UNAVAILABLE');
    }
  }

  async availability(): Promise<{ ok: boolean; reason?: string; shells: string[]; windowsBuild?: number }> {
    if (process.platform !== 'win32') return { ok: false, reason: 'The Terminal panel runs PowerShell on Windows.', shells: [] };
    if (this.activeTerminalHost()) {
      const build = Number(os.release().split('.')[2]);
      return { ok: true, shells: shells(), ...(Number.isFinite(build) && build > 0 ? { windowsBuild: build } : {}) };
    }
    try {
      await this.pty();
      // the view's reflow depends on the ConPTY version, which follows the Windows build
      const build = Number(os.release().split('.')[2]);
      return { ok: true, shells: shells(), ...(Number.isFinite(build) && build > 0 ? { windowsBuild: build } : {}) };
    } catch (err) {
      return { ok: false, reason: (err as Error).message, shells: [] };
    }
  }

  list(): TerminalRecord[] {
    return this.records.map((r) => ({ ...r, live: this.live.has(r.id) }));
  }

  get(id: string): TerminalRecord | undefined {
    const r = this.records.find((x) => x.id === id);
    return r ? { ...r, live: this.live.has(id) } : undefined;
  }

  /** Starts one PowerShell session in a project folder. The only way a terminal process is ever created. */
  async create(input: { root: string; path: string; shell?: string; cols?: number; rows?: number }): Promise<TerminalRecord> {
    if (this.stopping) throw coded('Lattice Aspect is shutting down.', 'UNAVAILABLE');
    assertProcessScopeOpen();
    if (this.live.size >= TERMINAL_LIMITS.live) throw coded(`At most ${TERMINAL_LIMITS.live} terminal sessions at a time. End one first.`, 'BAD_REQUEST');
    const r = this.deps.files.resolve(input.root, input.path);
    if (r.root.kind !== 'project') throw coded('Terminals open in a project folder.', 'FORBIDDEN');
    let isDir = false;
    try {
      isDir = fs.statSync(r.abs).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) throw coded('That folder does not exist.', 'NOT_FOUND');
    const available = shells();
    const shell = input.shell && available.includes(input.shell) ? input.shell : available[0];
    if (!shell) throw coded('No PowerShell was found on this machine.', 'UNAVAILABLE');
    const cols = clampInt(input.cols, 2, 500, 100);
    const rows = clampInt(input.rows, 1, 300, 30);

    const host = this.activeTerminalHost();
    if (host) {
      const created = await this.createOnHost(host, r, shell, cols, rows);
      if (created) return created;
    }

    const pty = await this.pty();
    const env = buildTerminalShellEnv(process.env);
    let nativeDone!: () => void;
    const nativeExit = new Promise<void>((r) => (nativeDone = r));
    // in its turn behind any end in progress (the header: one call into the backend at a time); a Quit or the limit reached
    // while it waited refuses it before anything starts
    const p = await this.serial(() => {
      if (this.stopping) throw coded('Lattice Aspect is shutting down.', 'UNAVAILABLE');
      if (this.live.size >= TERMINAL_LIMITS.live) throw coded(`At most ${TERMINAL_LIMITS.live} terminal sessions at a time. End one first.`, 'BAD_REQUEST');
      let started: IPty;
      try {
        started = pty.spawn(shell, ['-NoLogo'], { name: 'xterm-256color', cols, rows, cwd: r.abs, env, useConpty: true });
      } catch (err) {
        throw coded(`PowerShell could not start: ${(err as Error).message}`, 'UNAVAILABLE');
      }
      watchNativeExit(started, nativeDone);
      return started;
    });
    const record: TerminalRecord = { id: newId('term'), rootId: r.root.id, cwdRel: r.rel, cwd: r.abs, shell: path.basename(shell), title: `${path.basename(shell, '.exe')} · ${r.rel ? r.rel.split('/').pop() : r.root.label}`, createdAt: nowIso(), pid: p.pid, live: true };
    const jobKey = `terminal:${record.id}`;
    // attached right after the start (never awaited here: the broker is warm from the service's boot); what the shell
    // started meanwhile is adopted by parent chain. The broker compares the image Windows reports, which is the link's target.
    const job = this.jobs ? this.jobs.ownTerminal(jobKey, p.pid, realFile(shell)).then((id) => !!id, () => false) : Promise.resolve(false);
    const live: Live = { record, pty: p, buffer: '', clients: new Map(), pending: '', cols, rows, job, jobKey, nativeExit, stale: new Set() };
    this.live.set(record.id, live);
    this.records = [record, ...this.records].slice(0, TERMINAL_LIMITS.records);
    this.save();
    p.onData((d) => this.output(live, d));
    p.onExit(({ exitCode }) => {
      nativeDone();
      this.exited(live, exitCode, this.stopping ? 'service-stopped' : live.record.endedReason === 'ended' ? 'ended' : 'exited');
    });
    return { ...record };
  }

  /**
   * Routes a new live session through the supervised out-of-process terminal host (`SupervisedTerminalHostClient`).
   * Returns `undefined` when the host is unreachable or lost so `create()` falls back deterministically to in-process `node-pty`.
   */
  private async createOnHost(
    host: SupervisedTerminalHostClient,
    r: ReturnType<FileService['resolve']>,
    shell: string,
    cols: number,
    rows: number,
  ): Promise<TerminalRecord | undefined> {
    const id = newId('term');
    let nativeDone!: () => void;
    const nativeExit = new Promise<void>((res) => (nativeDone = res));
    const state: { live?: Live } = {};
    const earlyChunks: string[] = [];
    let earlyExit: number | undefined;

    const callbacks: TerminalEventCallbacks = {
      onData: (chunk) => {
        if (state.live) this.output(state.live, chunk);
        else earlyChunks.push(chunk);
      },
      onExit: (exitCode) => {
        nativeDone();
        if (state.live) {
          this.exited(state.live, exitCode, this.stopping ? 'service-stopped' : state.live.record.endedReason === 'ended' ? 'ended' : 'exited');
        } else {
          earlyExit = exitCode;
        }
      },
    };

    let info;
    try {
      info = await host.openSession({
        sessionId: id,
        cwd: r.abs,
        shell,
        args: ['-NoLogo'],
        env: buildTerminalShellEnv(process.env),
        cols,
        rows,
        callbacks,
      });
    } catch (err) {
      if (typeof host.removeSessionListener === 'function') {
        host.removeSessionListener(id, callbacks);
      }
      const code = (err as Error & { code?: string })?.code;
      const transportLost = code === 'NOT_CONNECTED' || code === 'DISCONNECTED' || code === 'WRITE_FAILED' || code === 'TIMEOUT' || !this.isHostActive(host);
      if (transportLost && !this.stopping) {
        this.newSessionsFallbackActive = true;
        return undefined;
      }
      throw coded(`PowerShell could not start: ${(err as Error).message}`, 'UNAVAILABLE');
    }

    if (this.stopping) {
      await host.endSession(id).catch(() => undefined);
      throw coded('Lattice Aspect is shutting down.', 'UNAVAILABLE');
    }
    if (this.live.size >= TERMINAL_LIMITS.live) {
      await host.endSession(id).catch(() => undefined);
      throw coded(`At most ${TERMINAL_LIMITS.live} terminal sessions at a time. End one first.`, 'BAD_REQUEST');
    }

    const record: TerminalRecord = {
      id,
      rootId: r.root.id,
      cwdRel: r.rel,
      cwd: r.abs,
      shell: path.basename(shell),
      title: `${path.basename(shell, '.exe')} · ${r.rel ? r.rel.split('/').pop() : r.root.label}`,
      createdAt: nowIso(),
      pid: info.pid,
      live: true,
      hosted: true,
    };
    const jobKey = `terminal:${record.id}`;
    // Custody for host-backed sessions lives on the supervised lattice-terminal-host child's Win32 terminal_interactive Job.
    const live: Live = {
      record,
      hostClient: host,
      hostCallbacks: callbacks,
      buffer: '',
      clients: new Map(),
      pending: '',
      cols,
      rows,
      job: Promise.resolve(false),
      jobKey,
      nativeExit,
      stale: new Set(),
    };
    state.live = live;
    this.live.set(record.id, live);
    this.records = [record, ...this.records].slice(0, TERMINAL_LIMITS.records);
    this.save();
    for (const chunk of earlyChunks) this.output(live, chunk);
    if (earlyExit !== undefined) {
      this.exited(live, earlyExit, this.stopping ? 'service-stopped' : live.record.endedReason === 'ended' ? 'ended' : 'exited');
    }
    return { ...record };
  }

  private output(live: Live, d: string): void {
    live.buffer += d;
    if (live.buffer.length > TERMINAL_LIMITS.scrollbackChars) {
      // keep the newest part, cut at a line start so the replay begins on a whole line
      const cut = live.buffer.length - TERMINAL_LIMITS.scrollbackChars;
      const nl = live.buffer.indexOf('\n', cut);
      live.buffer = live.buffer.slice(nl >= 0 && nl - cut < 4096 ? nl + 1 : cut);
    }
    live.pending += d;
    if (!live.flush) {
      live.flush = setTimeout(() => {
        live.flush = undefined;
        const chunk = live.pending;
        live.pending = '';
        if (chunk) this.deliver(live, chunk);
      }, 8);
    }
  }

  /** Output to each view, except one whose connection already holds about the bound: it is held back and repainted. */
  private deliver(live: Live, chunk: string): void {
    for (const c of live.clients.values()) {
      if (live.stale.has(c.id)) continue;
      if ((c.buffered?.() ?? 0) + chunk.length > TERMINAL_LIMITS.backlogBytes) {
        live.stale.add(c.id);
        this.watchStale(live);
        continue;
      }
      c.send({ t: 'out', d: chunk });
    }
  }

  /** While a view is held back: once its connection holds a quarter of the bound or less, it gets the scrollback afresh. */
  private watchStale(live: Live): void {
    if (live.repaint) return;
    live.repaint = setInterval(() => {
      for (const id of [...live.stale]) {
        const c = live.clients.get(id);
        if (!c) {
          live.stale.delete(id);
          continue;
        }
        if ((c.buffered?.() ?? 0) > TERMINAL_LIMITS.backlogBytes / 4) continue;
        live.stale.delete(id);
        c.send({ t: 'init', record: { ...live.record, live: true }, scrollback: live.buffer, controller: live.controller === id });
      }
      if (!live.stale.size && live.repaint) {
        clearInterval(live.repaint);
        live.repaint = undefined;
      }
    }, 250);
    live.repaint.unref();
  }

  private exited(live: Live, exitCode: number, reason: TerminalEndReason): void {
    if (!this.live.has(live.record.id)) return;
    if (live.flush) {
      clearTimeout(live.flush);
      live.flush = undefined;
      if (live.pending) this.deliver(live, live.pending);
      live.pending = '';
    }
    if (live.repaint) clearInterval(live.repaint);
    live.repaint = undefined;
    live.stale.clear();
    this.live.delete(live.record.id);
    const rec = this.records.find((x) => x.id === live.record.id);
    if (rec) {
      rec.endedAt = nowIso();
      rec.exitCode = exitCode;
      rec.endedReason = rec.endedReason === 'ended' ? 'ended' : reason;
      rec.live = false;
      this.save();
    }
    const record = { ...(rec ?? live.record), live: false };
    for (const c of live.clients.values()) c.send({ t: 'exit', record });
    live.clients.clear();
    if (live.hostClient) {
      if (live.hostCallbacks && typeof live.hostClient.removeSessionListener === 'function') {
        live.hostClient.removeSessionListener(live.record.id, live.hostCallbacks);
      }
      live.hostCallbacks = undefined;
      live.closed = true;
      return;
    }
    // ConPTY keeps its pipes until they are released (a session End or Quit closed has been already), in its turn behind any
    // end in progress (the header: one call into the backend at a time)
    if (!live.closed && live.pty) {
      const pty = live.pty;
      live.closed = true;
      void this.serial(() => { closeConsole(pty); });
    }
    this.letGo(live, reason === 'exited' && !live.ending);
  }

  /** The job after the shell's exit: a shell that exited by itself is released (what it started keeps running); after
   * End session or Quit the handle is closed, and kill-on-close ends anything the end did not. */
  private letGo(live: Live, selfExit: boolean): void {
    const jobs = this.jobs;
    if (!jobs) return;
    void live.job
      .then((attached) => {
        if (!attached) return;
        if (selfExit) return void jobs.release(live.jobKey);
        jobs.detach(live.jobKey);
      })
      .catch(() => undefined);
  }

  /** End session and Quit: the session's whole job in one call; without a job, its console closed directly (the shell and
   * what is attached to its console). Never by image name, by a walk of parent PIDs, or by a process number. One end at a
   * time, each holding the terminal backend until node-pty has reported its shell's exit (the header: one call into the
   * backend at a time), so no two shells this manager ends are in node-pty's exit path at once. */
  private async endSession(live: Live): Promise<void> {
    if (live.hostClient) {
      const host = live.hostClient;
      try {
        const ended = await host.endSession(live.record.id);
        if (typeof ended?.nativeExitObserved === 'boolean') {
          this.lastNativeExitObserved = ended.nativeExitObserved;
        }
        live.closed = true;
        this.exited(live, ended?.exitCode ?? -1, this.stopping ? 'service-stopped' : live.record.endedReason === 'ended' ? 'ended' : 'exited');
      } catch {
        live.closed = true;
        this.exited(live, -1, this.stopping ? 'service-stopped' : live.record.endedReason === 'ended' ? 'ended' : 'failed');
      }
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const attached = await Promise.race([live.job, new Promise<boolean>((r) => (timer = setTimeout(() => r(false), JOB_WAIT_MS)))]).finally(() => clearTimeout(timer));
    await this.serial(async () => {
      if (attached && this.jobs && (await this.jobs.endJob(live.jobKey)).result === 'ended') return settle(live.nativeExit, NATIVE_EXIT_WAIT_MS);
      if (!this.live.has(live.record.id) || live.closed || !live.pty) return;
      // no job, or Windows refused to end it: the console is closed directly, which ends what is attached to it (never
      // node-pty's kill(), which ends console processes by their numbers: closeConsole)
      if (closeConsole(live.pty)) { live.closed = true; return settle(live.nativeExit, NATIVE_EXIT_WAIT_MS); }
      throw coded('This session has no job, and this version of the terminal backend cannot close its console directly, so it was not ended (nothing is ended by its process number). Type exit in it to end it.', 'UNAVAILABLE');
    });
  }

  /** A view attaches: it gets the scrollback and then the live output. A session that ended reports so. */
  attach(id: string, client: TerminalClient): void {
    const live = this.live.get(id);
    const rec = this.get(id);
    if (!rec) {
      client.send({ t: 'error', message: 'That terminal session is not known to this service.' });
      return;
    }
    if (!live) {
      client.send({ t: 'exit', record: rec });
      return;
    }
    live.clients.set(client.id, client);
    if (!live.controller) live.controller = client.id;
    client.send({ t: 'init', record: { ...live.record, live: true }, scrollback: live.buffer, controller: live.controller === client.id });
  }

  detach(id: string, clientId: string): void {
    const live = this.live.get(id);
    if (!live) return;
    live.clients.delete(clientId);
    live.stale.delete(clientId);
    if (live.controller === clientId) {
      live.controller = live.clients.keys().next().value;
      if (live.controller) live.clients.get(live.controller)?.send({ t: 'control', controller: true });
    }
  }

  /** Keys typed in a view (the user's own input). The view typed in becomes the one the session's size follows. */
  input(id: string, clientId: string, data: string): void {
    const live = this.live.get(id);
    if (!live || typeof data !== 'string' || !data) return;
    if (data.length > TERMINAL_LIMITS.inputChars) return;
    this.takeControl(live, clientId);
    if (live.hostClient) {
      void live.hostClient.write(live.record.id, data).catch((err) => {
        if (!this.live.has(id) || live.ending || live.closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        live.clients.get(clientId)?.send({ t: 'error', message: `Terminal input failed: ${msg}` });
      });
      return;
    }
    live.pty?.write(data);
  }

  resize(id: string, clientId: string, cols: number, rows: number): void {
    const live = this.live.get(id);
    if (!live) return;
    if (live.controller && live.controller !== clientId) return;
    const c = clampInt(cols, 2, 500, live.cols);
    const r = clampInt(rows, 1, 300, live.rows);
    if (c === live.cols && r === live.rows) return;
    live.cols = c;
    live.rows = r;
    if (live.hostClient) {
      void live.hostClient.resize(live.record.id, c, r).catch((err) => {
        if (!this.live.has(id) || live.ending || live.closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        live.clients.get(clientId)?.send({ t: 'error', message: `Terminal resize failed: ${msg}` });
      });
      return;
    }
    // in its turn behind any end in progress (the header: one call into the backend at a time)
    void this.serial(() => {
      if (!this.live.has(id) || !live.pty) return;
      try {
        live.pty.resize(c, r);
      } catch {
        // the process is exiting
      }
    });
  }

  focus(id: string, clientId: string): void {
    const live = this.live.get(id);
    if (live) this.takeControl(live, clientId);
  }

  private takeControl(live: Live, clientId: string): void {
    if (live.controller === clientId || !live.clients.has(clientId)) return;
    const prev = live.controller;
    live.controller = clientId;
    if (prev) live.clients.get(prev)?.send({ t: 'control', controller: false });
    live.clients.get(clientId)?.send({ t: 'control', controller: true });
  }

  /** "End session": the user's explicit choice. Ends the shell and what it runs in its console. */
  end(id: string): TerminalRecord {
    const live = this.live.get(id);
    const rec = this.records.find((x) => x.id === id);
    if (!rec) throw coded('Terminal session not found', 'NOT_FOUND');
    if (!live) return { ...rec, live: false };
    rec.endedReason = 'ended';
    live.record.endedReason = 'ended';
    if (!live.ending) {
      live.ending = true;
      const ending = this.endSession(live).catch(() => undefined);
      if (live.hostClient) live.endPromise = ending;
    }
    // backend reports the exit asynchronously; record it now in case it never does
    setTimeout(() => this.exited(live, -1, 'ended'), live.hostClient ? 4000 : 1500).unref();
    return { ...rec, live: true };
  }

  /**
   * Checkpoint C1: reconciles previously-hosted terminal records against a reattached
   * `SupervisedTerminalHostClient` after a service restart. Live PTYs are reattached with full
   * accumulated scrollback and live streaming; ended/missing ones are marked honestly.
   */
  async reattachHostedSessions(): Promise<{ readonly reattached: number; readonly ended: number }> {
    if (this.pendingRestartIds.size === 0) {
      return { reattached: 0, ended: 0 };
    }
    const host = this.activeTerminalHost();
    const hostSessions = host && host.isReattached()
      ? await host.listSessions().catch(() => [])
      : [];
    const byId = new Map(hostSessions.map((info) => [info.sessionId, info]));

    let reattached = 0;
    let ended = 0;
    for (const id of [...this.pendingRestartIds]) {
      this.pendingRestartIds.delete(id);
      const rec = this.records.find((r) => r.id === id);
      if (!rec) continue;
      const info = byId.get(id);
      if (host && info?.live && canonicalDir(info.cwd) === canonicalDir(rec.cwd) && !this.live.has(id) && !this.stopping) {
        let nativeDone!: () => void;
        const nativeExit = new Promise<void>((res) => (nativeDone = res));
        const state: { live?: Live } = {};
        const earlyChunks: string[] = [];
        let earlyExit: number | undefined;
        const callbacks: TerminalEventCallbacks = {
          onData: (chunk) => {
            if (state.live) this.output(state.live, chunk);
            else earlyChunks.push(chunk);
          },
          onExit: (exitCode) => {
            nativeDone();
            if (state.live) {
              this.exited(state.live, exitCode, this.stopping ? 'service-stopped' : state.live.record.endedReason === 'ended' ? 'ended' : 'exited');
            } else {
              earlyExit = exitCode;
            }
          },
        };
        try {
          const attached = await host.attach(id, callbacks);
          if (attached.info.live) {
            rec.live = true;
            rec.pid = attached.info.pid;
            rec.hosted = true;
            delete rec.endedAt;
            delete rec.endedReason;
            delete rec.exitCode;
            const scrollback = attached.scrollback.length > TERMINAL_LIMITS.scrollbackChars
              ? attached.scrollback.slice(-TERMINAL_LIMITS.scrollbackChars)
              : attached.scrollback;
            const live: Live = {
              record: rec,
              hostClient: host,
              hostCallbacks: callbacks,
              buffer: scrollback,
              clients: new Map(),
              pending: '',
              cols: attached.info.cols,
              rows: attached.info.rows,
              job: Promise.resolve(false),
              jobKey: `terminal:${rec.id}`,
              nativeExit,
              stale: new Set(),
            };
            state.live = live;
            this.live.set(rec.id, live);
            for (const chunk of earlyChunks) this.output(live, chunk);
            if (earlyExit !== undefined) {
              this.exited(live, earlyExit, this.stopping ? 'service-stopped' : 'exited');
            }
            reattached += 1;
            this.reattachedSessionCount += 1;
            continue;
          }
          host.removeSessionListener(id, callbacks);
        } catch {
          host.removeSessionListener(id, callbacks);
        }
      }
      rec.live = false;
      if (info && !info.live && info.exitCode !== undefined) {
        rec.endedAt = info.endedAt ?? nowIso();
        rec.exitCode = info.exitCode;
        rec.endedReason = 'exited';
        ended += 1;
      } else if (rec.pid && isHostProcessAlive(rec.pid)) {
        // Shell PID is still alive (e.g., failed reattach left an unowned host): never stamp a false endedAt/service-restart.
        delete rec.endedAt;
        delete rec.endedReason;
      } else {
        rec.endedAt = info?.endedAt ?? nowIso();
        rec.endedReason = 'service-restart';
        ended += 1;
      }
    }
    this.save();
    return { reattached, ended };
  }

  /** Quit: ends every session this service started, and nothing else; or preserves hosted PTYs when `preserveHosted: true` (service restart). */
  async stop(options?: { readonly preserveHosted?: boolean }): Promise<void> {
    this.stopping = true;
    const all = [...this.live.values()];
    const preserveHosted = Boolean(options?.preserveHosted);
    const preservedHostLives = preserveHosted
      ? all.filter((l) => Boolean(l.hostClient && l.hostClient.getTelemetry().survivesServiceRestart))
      : [];
    const preservedIds = new Set(preservedHostLives.map((l) => l.record.id));
    const hostLives = all.filter((l) => !!l.hostClient && !preservedIds.has(l.record.id));
    const localLives = all.filter((l) => !l.hostClient);

    for (const l of preservedHostLives) {
      if (l.flush) { clearTimeout(l.flush); l.flush = undefined; }
      if (l.repaint) { clearTimeout(l.repaint); l.repaint = undefined; }
      l.clients.clear();
      l.stale.clear();
      if (l.hostClient && l.hostCallbacks) {
        l.hostClient.removeSessionListener(l.record.id, l.hostCallbacks);
      }
      l.record.live = true;
      l.record.hosted = true;
      delete l.record.endedAt;
      delete l.record.endedReason;
      this.live.delete(l.record.id);
    }
    if (preservedHostLives.length > 0) {
      this.save();
    }

    for (const l of hostLives) {
      if (l.endPromise) {
        await l.endPromise.catch(() => undefined);
        continue;
      }
      if (l.ending || l.closed) continue;
      l.ending = true;
      l.endPromise = this.endSession(l).catch(() => undefined);
      await l.endPromise;
    }
    await Promise.all(
      localLives.map(async (l) => {
        if (l.ending || l.closed) return;
        l.ending = true;
        await this.endSession(l).catch(() => undefined);
      }),
    );
    const t0 = Date.now();
    while (this.live.size && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 50));
    for (const l of [...this.live.values()]) this.exited(l, -1, 'service-stopped');
    // the consoles those exits release, in their turn
    await settle(this.gate, NATIVE_EXIT_WAIT_MS);
    this.unsubHostLost?.();
    this.unsubHostLost = undefined;
    this.subscribedHost = undefined;
  }

  /** Alias for `stop()` so callers using `stopAll()` tear down all sessions through the same path. */
  stopAll(): Promise<void> {
    return this.stop();
  }
}

function realFile(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return file;
  }
}

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : dflt;
  return Math.min(hi, Math.max(lo, n));
}

let shellCache: string[] | undefined;
/** PowerShell 7 when installed, then Windows PowerShell. */
export function shells(): string[] {
  if (shellCache) return shellCache;
  const out: string[] = [];
  for (const exe of ['pwsh.exe', 'powershell.exe']) {
    try {
      // where.exe by its absolute path and over the PATH folders only, never the service's working folder (providers/common.ts)
      const where = whereArgs(exe);
      const found = execFileSync(where.file, where.args, { encoding: 'utf8', windowsHide: true, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
      if (found && fs.existsSync(found)) out.push(found);
    } catch {
      // not installed
    }
  }
  if (!out.length) {
    const fallback = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (fs.existsSync(fallback)) out.push(fallback);
  }
  shellCache = out;
  return out;
}
