import type { AgentOp, ReceiptStage, ReportStatus, RunContext, RunUsage, WorkCategory } from '../../../shared/collab/agents.js';
import type { CollabBody, CollabEvent, CollabResult } from '../../../shared/collab/ipc.js';
import type { AgentRef } from '../../../shared/collab/ids.js';

/**
 * The one coordination adapter between a shared project's runs and the app's scheduler (package 5A; ARCHITECTURE.md
 * decision 4: no second scheduler). It lives in the service, beside the engine's client, and does only this:
 *
 * - When the engine says a run of this device's agent may start (`agent-run-ready`), it asks the scheduler whether it can
 *   take it now (its slots, the pause, its provider: the scheduler's own rules), then claims the run through the engine
 *   (`agents.claim`: kept on this device first, then the host's acceptance), and only once the claim is held hands the
 *   scheduler the run's context: a new conversation, never a private session.
 * - Every stage the scheduler reports goes to the engine (`agents.report`), which keeps it before it sends it.
 * - When a stop is asked for (`agent-run-cancel`), it asks the scheduler to stop and reports a stop only when the
 *   scheduler confirms one; until then the run stays "stop requested".
 * - After a restart (the first event of each project, or `reconcile`), it asks the scheduler about each run this device
 *   claimed and has not finished: a finished one is reported as it finished, a running one is reattached, and one the
 *   runtime has no record of is reported as outcome unknown. Nothing is ever started a second time by itself.
 *
 * Since package 5B the collaboration module attaches it at its start over the app's own scheduler (scheduler.ts,
 * attach.ts) and detaches it when the module stops. Its tests drive it with stand-in runtimes only.
 */

export interface SharedRunRef {
  projectId: string;
  runId: string;
  attempt: number;
}

export interface RunResult {
  status: 'completed' | 'failed';
  output: string | null;
  observation?: string;
  outputHash?: string | null;
  externalId?: string | null;
  usage?: RunUsage | null;
  reason?: string | null;
}

/** What the scheduler is handed to say how a run goes; each call is kept and sent by the engine. */
export interface RunSink {
  running(observation?: string): Promise<void>;
  /** A tool stage or a progress note; `waiting` when the run waits for someone. `key` makes a repeat the same report. */
  stage(kind: 'tool' | 'progress' | 'waiting', observation: string, key: string): Promise<void>;
  finished(result: RunResult): Promise<void>;
  /** Package 5B: the runtime cannot say how the run ended (its turn's outcome is unknown). Reported once; never run again by itself. */
  unknown(observation: string): Promise<void>;
}

export type SchedulerStatus = { state: 'running' } | { state: 'finished'; result: RunResult } | { state: 'unknown' };

/** The scheduler's side, as the app's own scheduler (or a stand-in in tests) implements it. */
export interface SharedRunScheduler {
  admit(run: SharedRunRef & { agent: AgentRef | null; category: WorkCategory | null }): { ok: true } | { ok: false; why: string };
  start(context: RunContext, sink: RunSink): void | Promise<void>;
  /** Asks the runtime to stop; 'stopped' only when it confirmed the process ended. */
  stop(run: SharedRunRef): Promise<'stopped' | 'not-confirmed'>;
  /** What the runtime knows of a run (its durable output), after a restart. */
  status(run: SharedRunRef): SchedulerStatus | Promise<SchedulerStatus>;
  /** A run still running after this adapter restarted: given a sink again. */
  reattach?(run: SharedRunRef, sink: RunSink): void;
}

export interface CoordinatorEngine {
  request<O extends AgentOp>(op: O, body: CollabBody<O>): Promise<CollabResult<O>>;
  onEvent(fn: (event: CollabEvent) => void): () => void;
}

export interface CoordinatorOptions {
  now?: () => number;
  /** A claim the host has not answered yet is asked again this often, this many times (500 ms, 20). */
  claimDelayMs?: number;
  claimTries?: number;
  log?: (line: string) => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
const keyOf = (r: SharedRunRef) => `${r.projectId}:${r.runId}:${r.attempt}`;
const FINAL = new Set(['accepted', 'rejected']);

export class SharedRunCoordinator {
  private readonly engine: CoordinatorEngine;
  private readonly scheduler: SharedRunScheduler;
  private readonly o: CoordinatorOptions;
  private readonly now: () => number;
  /** Runs being claimed or run through this adapter, by project, run and attempt. */
  private readonly claiming = new Set<string>();
  private readonly running = new Map<string, { ref: SharedRunRef; inputHash: string; closed: boolean }>();
  private readonly stopping = new Set<string>();
  private readonly reconciled = new Map<string, Promise<void>>();
  private unsubscribe: (() => void) | null = null;
  /** For tests and diagnostics: how many times the scheduler was asked to start each run. */
  readonly starts = new Map<string, number>();

  constructor(engine: CoordinatorEngine, scheduler: SharedRunScheduler, o: CoordinatorOptions = {}) {
    this.engine = engine;
    this.scheduler = scheduler;
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  attach(): this {
    if (!this.unsubscribe) this.unsubscribe = this.engine.onEvent((e) => { void this.onEvent(e); });
    return this;
  }

  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private say(line: string): void {
    try { (this.o.log ?? (() => {}))(`[collab-agents-adapter] ${line.slice(0, 300)}`); } catch { /* nowhere to say it */ }
  }

  async onEvent(e: CollabEvent): Promise<void> {
    if (e.event !== 'agent-run-ready' && e.event !== 'agent-run-cancel') return;
    const ref: SharedRunRef = { projectId: e.projectId, runId: e.runId, attempt: e.attempt };
    try {
      await this.reconcile(e.projectId);
      if (e.event === 'agent-run-ready') await this.ready(ref);
      else await this.cancel(ref);
    } catch (error) {
      this.say(`Handling ${e.event} failed (${(error as Error)?.name ?? 'Error'}).`);
    }
  }

  /** Once per project per adapter: what this device claimed and did not finish, asked of the scheduler. */
  reconcile(projectId: string): Promise<void> {
    let p = this.reconciled.get(projectId);
    if (!p) { p = this.reconcileNow(projectId); this.reconciled.set(projectId, p); }
    return p;
  }

  private async reconcileNow(projectId: string): Promise<void> {
    const r = await this.engine.request('agents.local', { projectId: projectId as never });
    if (!r.ok) return;
    for (const run of r.runs) {
      const ref: SharedRunRef = { projectId, runId: run.runId, attempt: run.attempt };
      if (this.running.has(keyOf(ref)) || this.claiming.has(keyOf(ref)) || run.status === 'outcome-unknown') continue;
      // a result this device kept and has not had answered is the engine's to send again: nothing to ask
      if (run.lastStage === 'finished' && run.unsent > 0) continue;
      const known = await this.scheduler.status(ref);
      const sink = this.sinkFor(ref, '0'.repeat(64));
      if (known.state === 'finished') {
        await this.report(ref, known.result.status, 'reconciled', 'reconciled', known.result.observation ?? 'Reported after the device restarted, from the runtime\'s own record.', { output: known.result.output, outputHash: known.result.outputHash ?? null, externalId: known.result.externalId ?? null, usage: known.result.usage ?? null, reason: known.result.reason ?? null });
      } else if (known.state === 'running' && this.scheduler.reattach) {
        this.running.set(keyOf(ref), { ref, inputHash: '0'.repeat(64), closed: false });
        this.scheduler.reattach(ref, sink);
      } else if (known.state === 'unknown') {
        // never started again by itself: the outcome is unknown until someone looks
        await this.report(ref, 'outcome-unknown', 'reconciled', 'reconciled-unknown', 'The runtime has no record of this run after the device restarted; its outcome is unknown.', {});
      }
    }
  }

  private async ready(ref: SharedRunRef): Promise<void> {
    const key = keyOf(ref);
    if (this.claiming.has(key) || this.running.has(key)) return;
    this.claiming.add(key);
    try {
      const admitted = this.scheduler.admit({ ...ref, agent: null, category: null });
      if (!admitted.ok) return;
      for (let i = 0; i < (this.o.claimTries ?? 20); i++) {
        const r = await this.engine.request('agents.claim', { projectId: ref.projectId as never, runId: ref.runId as never, attempt: ref.attempt });
        if (!r.ok) return;
        if (r.claimed && r.context) {
          this.running.set(key, { ref, inputHash: r.context.inputHash, closed: false });
          this.starts.set(key, (this.starts.get(key) ?? 0) + 1);
          await this.scheduler.start(r.context, this.sinkFor(ref, r.context.inputHash));
          return;
        }
        if (r.durability === 'rejected' && r.code === 'not-allowed') {
          // the host refused it for access (a member removed, a grant revoked): this device declines it, once
          await this.report(ref, 'failed', 'declined', 'declined-access', 'The host refused to let this work start: the access it was asked under no longer holds.', { reason: 'access' });
          return;
        }
        if (FINAL.has(r.durability) || r.code === 'already-claimed' || r.code === 'not-waiting') return;
        await sleep(this.o.claimDelayMs ?? 500);
      }
    } finally {
      this.claiming.delete(key);
    }
  }

  private async cancel(ref: SharedRunRef): Promise<void> {
    const key = keyOf(ref), held = this.running.get(key);
    if (!held || held.closed || this.stopping.has(key)) return;
    this.stopping.add(key);
    try {
      const outcome = await this.scheduler.stop(ref);
      // only a stop the runtime confirmed is reported; otherwise it stays "stop requested" and is asked again later
      if (outcome === 'stopped' && !held.closed) {
        held.closed = true;
        await this.report(ref, 'stopped', 'stop-confirmed', 'stop-confirmed', 'The runtime confirmed the run stopped.', { cancellation: 'confirmed' });
        this.running.delete(key);
      }
    } finally {
      this.stopping.delete(key);
    }
  }

  private sinkFor(ref: SharedRunRef, inputHash: string): RunSink {
    const held = () => this.running.get(keyOf(ref));
    return {
      running: async (observation = 'Started.') => { if (!held()?.closed) await this.report(ref, 'running', 'started', 'started', observation, {}, inputHash); },
      stage: async (kind, observation, key) => { if (!held()?.closed) await this.report(ref, kind === 'waiting' ? 'waiting' : 'running', kind === 'tool' ? 'tool' : 'progress', `stage-${key}`.slice(0, 64), observation, {}, inputHash); },
      finished: async (result) => {
        const h = held();
        if (h?.closed) return;
        if (h) h.closed = true;
        await this.report(ref, result.status, 'finished', 'finished', result.observation ?? (result.status === 'completed' ? 'Completed.' : 'Failed.'), { output: result.output, outputHash: result.outputHash ?? null, externalId: result.externalId ?? null, usage: result.usage ?? null, reason: result.reason ?? null }, inputHash);
        this.running.delete(keyOf(ref));
      },
      unknown: async (observation) => {
        const h = held();
        if (h?.closed) return;
        if (h) h.closed = true;
        await this.report(ref, 'outcome-unknown', 'finished', 'outcome-unknown', observation, {}, inputHash);
        this.running.delete(keyOf(ref));
      },
    };
  }

  private async report(ref: SharedRunRef, status: ReportStatus, stage: ReceiptStage, stageKey: string, observation: string, more: { output?: string | null; outputHash?: string | null; externalId?: string | null; usage?: RunUsage | null; reason?: string | null; cancellation?: 'confirmed' | null }, inputHash = this.running.get(keyOf(ref))?.inputHash ?? '0'.repeat(64)): Promise<void> {
    const safeKey = stageKey.replace(/[^A-Za-z0-9_-]/g, '-').padEnd(8, '-').slice(0, 64);
    const r = await this.engine.request('agents.report', {
      projectId: ref.projectId as never, runId: ref.runId as never, attempt: ref.attempt, stageKey: safeKey, status, reason: more.reason ?? null,
      receipt: { stage, inputHash, outputHash: more.outputHash ?? null, externalId: more.externalId ?? null, at: this.now(), observation: observation.slice(0, 2000), cancellation: more.cancellation ?? null, usage: more.usage ?? null, output: more.output === undefined ? null : more.output },
    });
    if (!r.ok) this.say(`A report was not kept (${r.code}).`);
  }
}
