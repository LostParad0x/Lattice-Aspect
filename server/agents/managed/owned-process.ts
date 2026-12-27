import type { ChildProcess } from 'node:child_process';
import { bounded, trackProcess } from '../../lib/process-scope.js';
import { inspectWindowsProcess } from './windows-process.js';
import { isSystemConsoleHost, jobAtExit, reapAbandonedHelpers, runtimeJobs, sameExecutable, type HelperCleanup, type JobMember, type JobSnapshot, type RuntimeJobs } from './runtime-job.js';
import { isStartedChild, startedVia, startOf } from './runtime-starter.js';
import type { RuntimeStart } from './contract.js';
import type { OwnedProcessIdentity, RuntimeCleanupCause, RuntimeTree } from '../../../shared/unified.js';

/** Close the owned transport cooperatively. Never turn a recycled numeric PID into termination authority.
 * If the native runtime fails to exit, retain ownership: neither EOF nor an interrupt receipt proves exit.
 * There is deliberately no taskkill/tree-kill fallback. The service's process scope retains an unclosed child.
 */
// The pinned Claude SDK closes with a 2s cooperative grace then 5s escalation. Observe those phases
// before the bounded 3s pipe-drain allowance; timeout is cleanup-pending, never loss of a known turn result.
export const SDK_CLEANUP_GRACE_MS = 2000 + 5000;
export const TRANSPORT_DRAIN_MS = 3000;
/** Job-backed runtimes (runtime-job.ts) wait this long for a cooperative exit before looking for abandoned helpers. */
export const HELPER_GRACE_MS = 4000;
/** How long identify waits for Node to tell an exit Windows has already reported (owned-process.ts identify). */
export const IDENTIFY_EXIT_MS = 5000;
const UNCONFIRMED = 'Owned runtime exit is unconfirmed; repository ownership is retained.';
const EXIT_RECHECK_MS = 200, EXIT_RECHECKS = 5;
const PROGRAM_CLEANUP_PASSES = 8;
/** Normal OpenCode cleanup: two member ends can each wait 5 s in the broker, with time left for adoption and reads. */
export const PROGRAM_CLEANUP_MS = 15_000;
const waitForExitRecheck = (ms = EXIT_RECHECK_MS) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** ownership: the runtime runs in its own Windows job keyed by its generation; close() may end only this generation's
 * abandoned Codex file helpers (reapAbandonedHelpers), and reports what it ended or could not end through tree().
 * A separate read-only Codex check, with no action, may also end its own attached job if it ignores EOF.
 * end() is a forced end (Stop, Quit, the watchdog, custody End): with a job it ends the whole job in one call. */
export interface ProcessOwnership { jobs: Pick<RuntimeJobs, 'own' | 'members' | 'end' | 'detach'> & Partial<Pick<RuntimeJobs, 'endJob' | 'force' | 'isForced' | 'adopt' | 'adoptMembers' | 'isAttached' | 'holdAfterExit' | 'inspect'>>; key: string; executable: string; discoveryOnly?: boolean; endProgramAfterRootExit?: boolean; normalProgramCleanup?: () => boolean }
/** The generation a job key belongs to: a further transport of one turn is keyed `<generation>:<n>` (claude.ts). */
export const generationOf = (key: string) => key.split(':')[0]!;
const isRustBrokerKey = (j: ProcessOwnership['jobs'], k: string): boolean => {
  const probe = j as unknown as { isRustOwned?: (key: string) => boolean };
  return typeof probe.isRustOwned === 'function' && probe.isRustOwned(k);
};

/** Check the same job again if a member vanishes or its identity is temporarily unreadable. Only its broker can end it. */
async function endOwnedPrograms({ jobs, key }: ProcessOwnership, runtime: OwnedProcessIdentity, deadline: number, stopped: Promise<undefined>) {
  let snapshot: JobSnapshot | undefined;
  let passes = 0, observationDeadline = deadline;
  const canContinue = (until: number) => !jobs.isForced?.(key) && jobs.isAttached?.(key) !== false && performance.now() < until;
  const waitFor = async <T>(work: () => Promise<T>, until = deadline) => {
    if (jobs.isForced?.(key)) return undefined;
    const remaining = until - performance.now();
    if (remaining <= 0) return undefined;
    // The broker may still finish a submitted request. Ignore late replies even if the timer has yet to run.
    const request = Promise.resolve().then(() => canContinue(until) ? work() : undefined);
    const reply = await bounded(Promise.race([request, stopped]), Math.ceil(remaining), UNCONFIRMED).catch(() => undefined);
    return canContinue(until) ? reply : undefined;
  };
  const adopted = await waitFor(async () => { await jobs.adoptMembers?.(key); return true; });
  if (!adopted) return { snapshot, confirmed: false };
  while (canContinue(observationDeadline)) {
    const fresh = await waitFor(() => jobs.members(key), observationDeadline);
    if (!fresh || !canContinue(observationDeadline)) break;
    snapshot = fresh;
    if (!snapshot.attached || snapshot.error) break;
    const members = snapshot.members.filter(member => !isSystemConsoleHost(member.executable));
    const readable = members.filter((member): member is JobMember & { executable: string } => member.state === 'running' && !!member.executable && member.createdAt !== '0');
    if (readable.length === members.length) {
      const programs = readable.filter(member => !(member.pid === runtime.pid && member.createdAt === runtime.createdAt) && sameExecutable(member.executable, runtime.executable));
      if (!programs.length) return { snapshot, confirmed: canContinue(observationDeadline) };
      if (passes++ === PROGRAM_CLEANUP_PASSES) break;
      let raced = false;
      for (const { pid, createdAt, executable } of programs) {
        if (!canContinue(observationDeadline)) return { snapshot, confirmed: false };
        // A verified member gets the remaining cleanup budget to exit, independently of the transient read window.
        const result = await waitFor(() => jobs.end(key, { pid, createdAt, executable }, false));
        if (result === 'gone') continue;
        if (result !== 'inaccessible' && result !== 'not-member' && result !== 'reused') return { snapshot, confirmed: false };
        raced = true;
        break;
      }
      if (!raced) continue;
    }
    const now = performance.now();
    observationDeadline = Math.min(observationDeadline, now + EXIT_RECHECKS * EXIT_RECHECK_MS);
    if (now >= observationDeadline) break;
    await waitForExitRecheck(Math.min(EXIT_RECHECK_MS, observationDeadline - now));
  }
  return { snapshot, confirmed: false };
}

export function ownedProcess(child: ChildProcess, timeoutMs = SDK_CLEANUP_GRACE_MS + TRANSPORT_DRAIN_MS, custodyActionId?: string, ownership?: ProcessOwnership) {
  const discoveryOnly = ownership?.discoveryOnly === true && custodyActionId === undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  let ending: Promise<void> | undefined;
  let stopProgramCleanup: (() => void) | undefined;
  let forced = false, timedOut = false;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let identity: OwnedProcessIdentity | undefined;
  let job: RuntimeTree['job'] | undefined;
  /** The job as this owner let it go (settleJob), and whether a forced end ended it whole (endJob): what the tree reports from
   * then on. Before, a job held through a broker that has gone is unavailable until a new broker takes it back (second
   * review, B2: never 'attached' for a job no broker holds). */
  let settled: RuntimeTree['job'] | undefined, endedJob = false, requiredJobEndFailed = false, programCleanupUncertain = false, unresolvedJobEnd = false;
  const jobNow = (): RuntimeTree['job'] | undefined => job !== 'attached' || !ownership ? job : settled ?? (ownership.jobs.isAttached && !ownership.jobs.isAttached(ownership.key) ? 'unavailable' : 'attached');
  // OpenCode's direct ACP wrapper may exit while its broker-owned private server remains live. A StartedChild already has
  // the broker-authenticated identity and key before own() records it, so this narrow policy may query that known key.
  const strictBrokerJobAttached = () => ownership?.endProgramAfterRootExit === true && isStartedChild(child) && !!child.identity && ownership.jobs.isAttached?.(ownership.key) === true;
  const strictJobAttached = () => jobNow() === 'attached' || strictBrokerJobAttached();
  let cleanup: HelperCleanup | undefined, checkedAt: string | undefined, reaping: Promise<HelperCleanup> | undefined;
  let atExit: RuntimeTree['atExit'];
  // A successful end can detach the job before the final member query. Keep the broker's
  // explicit zero separately. A missing count, root exit or detached handle proves nothing.
  let endedEmpty = false;
  const originalKill = child.kill;
  // The SDK may escalate through the same owned ChildProcess. Record that cause as well.
  const observedKill: typeof child.kill = function(signal) { forced = true; return originalKill.call(child, signal); };
  child.kill = observedKill;
  const closeEvent = new Promise<void>(resolve => child.once('close', (code, signal) => {
    closed = true; exit = { code, signal };
    if (child.kill === observedKill) child.kill = originalKill;
    resolve();
  }));
  // Its exit as Node tells it ('exit' comes before 'close', which also waits for its pipes): from then on Node no longer holds
  // the process, so its number may belong to another process (identify).
  const exitSeen = () => typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
  const exitEvent = new Promise<void>(resolve => { child.once('exit', () => resolve()); void closeEvent.then(resolve); });
  // Ending a helper can let the runtime close while the cleanup is still recording what it ended: observers of the
  // exit (custody) wait for that record, so the evidence and the cause always describe the same cleanup.
  // A generation whose end was forced (Stop, Quit, the watchdog) ends what is left of its job once the runtime itself has
  // exited, before the job is let go. A normal finish ends nothing (herdr-core de6cc39). Then one last look at the job is
  // the exit evidence custody reads (tree().atExit); a job that cannot be read gives none.
  // Kept processes (the owner, 2026-11-20): a normal finish that left members running no longer lets
  // the job go here. It is held (runtime-job.ts holdAfterExit), still attached, for the service to keep as a named, stoppable
  // process of the conversation or to let go as before; nothing is ended either way.
  const settleJob = async () => {
    // a runtime the broker started is in its job from creation; one that exited before anyone asked for that job still
    // lets it go here (runtime-starter.ts)
    if (ownership && job !== 'attached' && isStartedChild(child) && child.identity) {
      if (ownership.endProgramAfterRootExit === true) {
        // Retain the broker-born key even while no broker holds it. jobNow() then reports unavailable now and attached if
        // recovery takes it back, rather than concealing unresolved private-server cleanup from custody.
        job = 'attached';
        settled = undefined;
      }
      if (strictBrokerJobAttached()) { /* continue into the strict whole-job end */ }
      else {
        // Preserve a known OpenCode key for a recovering broker. Legacy providers keep their historical detach here.
        if (ownership.endProgramAfterRootExit === true) { requiredJobEndFailed = true; return; }
        ownership.jobs.detach(ownership.key);
        return;
      }
    }
    if (!ownership || job !== 'attached') return;
    const { jobs, key } = ownership;
    if (jobNow() !== 'attached') {
      if (ownership.endProgramAfterRootExit === true) {
        // endJob can remove the broker's attachment before Node delivers the root close. That confirmed whole-job end
        // is final, not a broker-loss failure and must not be attempted again by settleJob.
        if (endedJob) { jobs.detach(key); settled = 'unavailable'; return; }
        // No sticky unavailable state: RuntimeJobs can take this exact key back after its broker restarts.
        requiredJobEndFailed = true;
        settled = undefined;
        return;
      }
      settled = 'unavailable';
      jobs.detach(key);
      return;
    }
    let forcedEnd = false;
    const selective = ownership.endProgramAfterRootExit === true;
    try {
      // A normal OpenCode ACP wrapper exit can leave its private server (the same exact program) in this job. End only
      // members the broker can still prove have that program identity. Tool-launched programs stay held with the job, like
      // every other runtime. Persistent identity uncertainty keeps the exact job attached for custody.
      if (selective && !jobs.isForced?.(key)) {
        // Keep non-OpenCode children only after ACP positively recorded an orderly completion. Cancellation, a protocol
        // change, or an unknown receipt retains the exact job rather than treating a wrapper exit as normal.
        programCleanupUncertain = true;
        if (ownership.normalProgramCleanup?.() === true && identity) {
          const deadline = performance.now() + PROGRAM_CLEANUP_MS;
          const stopped = new Promise<undefined>(resolve => { stopProgramCleanup = () => resolve(undefined); });
          const { snapshot, confirmed } = await endOwnedPrograms(ownership, identity, deadline, stopped);
          const evidence = snapshot && jobAtExit(snapshot);
          programCleanupUncertain = !confirmed || performance.now() >= deadline;
          if (!programCleanupUncertain || evidence?.live) atExit = evidence;
        }
      }
      // Explicit Stop, Quit, watchdog and failed-turn cleanup remain whole-job ends. A normal root exit is never forced.
      forcedEnd = !!jobs.isForced?.(key);
      // what its members started outside the job (a Git Bash shell's programs break away from it: the kept-shells proof,
      // 2026-11-20) is brought in first, so a forced end ends it and a normal end names it in the exit evidence (kept, or
      // held by custody as any named leftover)
      if (forcedEnd && !endedJob && !discoveryOnly) {
        const ended = await jobs.endJob?.(key, { adopt: true }).catch(() => undefined);
        if (ended?.result === 'ended') { endedJob = true; endedEmpty = ended.remaining === 0; requiredJobEndFailed = false; unresolvedJobEnd = false; }
        else if (selective) requiredJobEndFailed = true;
        else if (isRustBrokerKey(jobs, key) && ended && ended.result !== 'detached') unresolvedJobEnd = true;
      }
      if (forcedEnd || !selective) {
        if (!forcedEnd && !discoveryOnly) await jobs.adoptMembers?.(key);
        // A console host can outlive its client by a moment, with its image not yet readable: look again, at most 1 s.
        let snapshot = await jobs.members(key);
        for (let i = 0; i < EXIT_RECHECKS && jobAtExit(snapshot)?.live; i++) { await waitForExitRecheck(); snapshot = await jobs.members(key); }
        atExit = jobAtExit(snapshot);
      }
    } catch {
      atExit = undefined;
      // A broker/member failure or a raced final snapshot is not proof that this job is empty. Retain its exact key for
      // custody/recovery instead of detaching members that could no longer be verified.
      if (selective) programCleanupUncertain = true;
    }
    finally {
      stopProgramCleanup = undefined;
      if (endedJob) programCleanupUncertain = false;
      settled = jobNow();
      if (selective && !endedJob && settled !== 'attached') {
        programCleanupUncertain = true;
        atExit = undefined;
      }
      // A failed required whole-job end is unresolved custody, not a clean completion and never a direct-PID fallback.
      // Keep the broker ownership/evidence so a later explicit Stop, app shutdown, or recovery can retry it.
      const retain = (selective && (requiredJobEndFailed || programCleanupUncertain))
        || (isRustBrokerKey(jobs, key) && forcedEnd && !endedJob && (unresolvedJobEnd || (atExit?.live ?? 0) > 0));
      if (!retain) {
        if (!forcedEnd && atExit?.live && settled === 'attached' && jobs.holdAfterExit) jobs.holdAfterExit(key, generationOf(key), { atExit });
        else {
          jobs.detach(key);
          // A forced OpenCode job was ended as a whole, so it must not look attached or be ended a second time.
          if (selective && forcedEnd) settled = 'unavailable';
        }
      } else {
        // tree() rechecks isAttached() after a broker recovery; never cache a transient loss or detach its key.
        settled = undefined;
      }
    }
  };
  let owning: Promise<void> | undefined;
  // An attach still in flight when the runtime exits finishes first, so its job is settled and let go, never leaked.
  const exited = closeEvent.then(async () => { if (reaping) await reaping.catch(() => undefined); if (owning) await owning.catch(() => undefined); await settleJob(); });
  const cleanupCause = (): RuntimeCleanupCause => {
    if (!exit) return timedOut ? 'timed-out' : 'unknown';
    // an exit whose code could not be read (a started runtime no broker held when it ended: runtime-starter.ts) is not
    // known to be clean, nor to be a failure
    if (exit.code === null && !exit.signal && !forced) return 'unknown';
    // A job-backed exit after named leftovers were ended is helper-cleanup even when an earlier wait had timed out.
    return requiredJobEndFailed || programCleanupUncertain ? 'unknown' : forced || exit.signal ? 'forced' : exit.code === 0 && cleanup?.ended.length ? 'helper-cleanup' : timedOut ? 'timed-out' : exit.code === 0 ? 'cooperative' : 'unexpected';
  };
  const close = (): Promise<void> => {
    if (closed) return exited;
    if (!closing) {
      closing = (async () => {
        if (!closed) child.stdin?.end();
        if (!ownership || (!strictJobAttached() && job !== 'attached') || !identity) return bounded(exited, timeoutMs, UNCONFIRMED);
        // The exit work (a forced generation's leftovers, the job's evidence) is part of closing.
        try { await bounded(closeEvent, HELPER_GRACE_MS, UNCONFIRMED); } catch { /* inspect this generation's job */ }
        if (closed) return exited;
        if (discoveryOnly && process.platform === 'win32') return end();
        reaping = reapAbandonedHelpers(ownership.jobs, ownership.key, identity);
        try { cleanup = await reaping; } finally { checkedAt = new Date().toISOString(); }
        try {
          await bounded(exited, cleanup.ended.length ? timeoutMs : Math.max(1000, timeoutMs - HELPER_GRACE_MS), UNCONFIRMED);
        } catch (error) {
          // During service/process-scope shutdown an OpenCode wrapper that ignores EOF must not leave its private ACP
          // server behind. Its required job end has the same no-direct-PID-fallback rule as an explicit Stop.
          if (ownership?.endProgramAfterRootExit !== true) throw error;
          await end();
        }
      })().catch(error => { timedOut = true; closing = undefined; throw error; });
    }
    return closing;
  };
  /** Before the first request: attach this generation's job (exact executable, parent = this service). The broker also
   * adopts what the runtime already started (runtime-job.ts Adopt). Concurrent callers share one attach. A runtime the
   * broker is still starting (runtime-starter.ts) is waited for: it is created in its job, which own then names. */
  const own = (): Promise<void> => {
    const starting = startOf(child);
    if (owning || !ownership || job || closed || !child.pid && !starting) return owning ?? Promise.resolve();
    const { jobs, key, executable } = ownership;
    return owning = (async () => {
      if (starting && !(await starting)) return;
      const pid = child.pid;
      if (closed || !pid) return;
      const owned = await jobs.own(key, pid, executable);
      job = owned ? 'attached' : 'unavailable';
      if (owned && !identity) identity = owned;
    })();
  };
  /** Adopt into the job what the runtime started outside it since the attach (claude.ts calls this right before input and,
   * on a Trusted turn that did not wait for its named MCP servers, as each comes up and when their watch ends). */
  const adopt = async () => { if (owning) await owning.catch(() => undefined); if (ownership && jobNow() === 'attached' && !closed) return ownership.jobs.adopt?.(ownership.key); };
  // the identity is recorded with how the process was started (runtime-starter.ts startedVia): the turn's stage record and
  // its activity say which way it started, and a runtime the starter started says so if the starter stops
  // A runtime that ends before its identity is read (open fault 1, 2026-11-23: a Cursor stand-in, whose message is on its
  // command line, can finish its whole turn first) is taken as one whose close was seen first always was: it returns with no
  // identity recorded, and its exit is handled as any exit is (the adapter's own "exited before…" or its result). Two things
  // make that so whatever the timing. Its number is never read once Node has seen its exit, and a read Node's exit overtook is
  // not taken: Node holds the process until that exit, so a read it did not overtake was of this runtime, and one it did may
  // have been of another process given the same number (which, recorded, a later end by identity would have ended). And an
  // answer that it has ended (Inspect: signalled, or no process has the number), which can come back before Node tells the
  // exit, waits for that exit, at most IDENTIFY_EXIT_MS. An identity that cannot be read from a live runtime still withholds
  // input, as before.
  const identify = async (record?: (identity: OwnedProcessIdentity, start?: RuntimeStart) => void) => {
    if (!record || closed || closing || ending) return;
    const starting = startOf(child);
    if (starting && !(await starting) && !closed && !closing && !ending) throw new Error('Owned runtime did not start; input is withheld.');
    if (closed || closing || ending) return;
    if (!child.pid) { if (closed) return; throw new Error('Owned runtime did not expose a process identity before input.'); }
    if (exitSeen()) return;
    const observed = (process.platform === 'win32' && ownership && ownership.jobs !== runtimeJobs && ownership.jobs.inspect
      ? await ownership.jobs.inspect(child.pid)
      : undefined) ?? await inspectWindowsProcess(child.pid);
    if (closed || closing || ending || exitSeen()) return;
    if (observed.state === 'same' && observed.identity) {
      if (identity && (identity.createdAt !== observed.identity.createdAt || identity.pid !== observed.identity.pid)) throw new Error('Owned runtime identity differs between observations; input is withheld.');
      identity = observed.identity; record(observed.identity, startedVia(child)); return;
    }
    if (observed.state === 'gone') await bounded(exitEvent, IDENTIFY_EXIT_MS, 'its exit was not told').catch(() => undefined);
    if (closed || exitSeen()) return;
    throw new Error('Exact process creation time and executable could not be persisted; input is withheld.');
  };
  const end = () => {
    // A wrapper may close while an OpenCode private-server child remains in its job. Only an explicit provider lifecycle
    // policy may end that attached job after its root is gone; other runtimes retain their normal kept-process behavior.
    // A successful job end is not a receipt that Node observed the root exit. Do not issue endJob a second time, but
    // retain the same bounded proof requirement until the owned handle actually closes.
    if (ending) return ending;
    if (endedJob) return closed ? Promise.resolve() : bounded(exited, TRANSPORT_DRAIN_MS, 'The job of this runtime was ended; its exit is still unconfirmed.');
    if (closed && !ownership?.endProgramAfterRootExit) return Promise.resolve();
    // concurrent callers share one end; a failed end is not kept (2026-11-20 cross-check, R4), as a failed close is not: the
    // next Stop, forced end or Quit acts again (its job's end, or the kill, asked once more) instead of being given the
    // same rejection until the runtime exits by itself
    if (!ending) ending = Promise.resolve().then(async () => {
      if (endedJob) return;
      // Discovery has no conversation or user work. Only the job attached before its first request can be
      // ended on timeout. Never adopt other processes, fall through to the direct handle, or infer exit from EOF.
      if (discoveryOnly) {
        if (closed) return;
        const { jobs, key } = ownership;
        if (process.platform !== 'win32' || !identity || identity.pid !== child.pid || job !== 'attached'
          || !jobs.endJob || jobs.isAttached?.(key) !== true) throw new Error(UNCONFIRMED);
        const receipt = await jobs.endJob(key, { adopt: false });
        if (receipt.result !== 'ended' || receipt.remaining !== 0) throw new Error(UNCONFIRMED);
        forced = endedJob = endedEmpty = true;
        return bounded(exited, TRANSPORT_DRAIN_MS, UNCONFIRMED);
      }
      const rustOwned = ownership ? isRustBrokerKey(ownership.jobs, ownership.key) : false;
      if (closed && !ownership?.endProgramAfterRootExit && !rustOwned) return;
      if (closed && ownership?.endProgramAfterRootExit && !strictJobAttached()) {
        requiredJobEndFailed = true;
        throw new Error('The required OpenCode runtime job is unavailable after its root exited; ownership could not be ended.');
      }
      if (process.platform !== 'win32') throw new Error('Owned-handle termination is validated for Windows only.');
      // A forced end. With a job, this generation's whole job ends in one call: the runtime and everything it started
      // (tool shells, MCP servers, dev servers of this turn), which the direct handle alone used to leave running. What its
      // members started outside the job (a Git Bash shell's programs break away) is brought in first (adopt).
      if (ownership) {
        ownership.jobs.force?.(ownership.key);
        if (rustOwned && (!ownership.jobs.endJob || !strictJobAttached())) {
          unresolvedJobEnd = true;
          throw new Error('Provider broker job is detached or unavailable; descendant custody remains unresolved.');
        }
        if (strictJobAttached() && ownership.jobs.endJob) {
          // A refused Stop can leave a provisional member list while the root is
          // still running. A later zero-member receipt for this exact job supersedes
          // that list even if the broker detaches before the root's close event.
          const priorMembers = rustOwned && unresolvedJobEnd ? atExit : undefined;
          let endErr: unknown;
          const ended = await ownership.jobs.endJob(ownership.key, { adopt: true }).catch((err) => {
            endErr = err;
            return undefined;
          });
          if (ended?.result === 'ended') {
            if (ended.remaining === 0 && priorMembers && atExit === priorMembers) atExit = undefined;
            forced = true; endedJob = true; endedEmpty = ended.remaining === 0; requiredJobEndFailed = false; programCleanupUncertain = false; unresolvedJobEnd = false;
            // A confirmed whole-job end supersedes any still-pending selective broker reply.
            stopProgramCleanup?.();
            if (!closed) {
              await bounded(exited, TRANSPORT_DRAIN_MS, 'The job of this runtime was ended; its exit is still unconfirmed.');
            }
            return;
          }
          // When routed through the Rust provider broker (LATTICE_NATIVE_PROVIDER_BROKER=on), NEVER claim
          // forced Stop succeeded or degrade to a root-only child.kill() if endJob failed, refused, detached
          // with uncertain descendants, or reported surviving members; retain custody!
          if (rustOwned) {
            const snap = await ownership.jobs.members(ownership.key).catch(() => undefined);
            if (snap) atExit = jobAtExit(snap);
            if (closed && !endErr && ended?.result === 'detached' && snap?.attached && atExit?.live === 0) {
              forced = true; endedJob = true; unresolvedJobEnd = false;
              return;
            }
            unresolvedJobEnd = true;
            const liveCount = ended?.remaining ?? atExit?.live ?? 1;
            const detail = endErr instanceof Error ? endErr.message : undefined;
            throw new Error(
              detail
                ? `Owned runtime job end failed (${detail}); descendant custody remains unresolved.`
                : `Owned runtime job could not be confirmed empty (${liveCount} live process${liveCount === 1 ? '' : 'es'} remaining); descendant custody remains unresolved.`,
            );
          }
        }
        // OpenCode starts its private ACP server inside this job. Ending its root handle after the broker rejected a
        // required job end could leave that server running, so retain custody for a later retry instead of degrading to
        // a direct-PID kill. Other providers retain the long-standing direct-handle fallback below.
        if (ownership.endProgramAfterRootExit === true) {
          requiredJobEndFailed = true;
          throw new Error('The required OpenCode runtime job could not be ended; ownership is retained for a later retry.');
        }
      }
      // Node's ChildProcess.kill calls uv_process_kill on this still-owned Windows handle. It does not
      // reopen a numeric PID; libuv guarantees this cannot terminate a process reusing the PID.
      if (!closed && !child.kill('SIGTERM')) throw new Error('Owned handle could not end the direct runtime.');
      await bounded(exited, TRANSPORT_DRAIN_MS, 'Direct-runtime termination requested; exit is still unconfirmed.');
    }).catch(error => { ending = undefined; throw error; });
    return ending;
  };
  /** One exact blocker the user chose to end (or a helper ended after a restart): a member of this job while it is
   * attached, otherwise only an exact Codex file helper with the recorded identity. */
  const endMember = async (member: { pid: number; createdAt: string; executable: string }, helperOnly: boolean) => {
    if (!ownership) return 'detached' as const;
    const held = jobNow() === 'attached';
    const result = await ownership.jobs.end(held && !closed ? ownership.key : undefined, member, helperOnly || !held || closed);
    const blocker = cleanup?.blockers.find(b => b.pid === member.pid && b.createdAt === member.createdAt);
    if (result === 'gone' && cleanup && blocker) cleanup = { ...cleanup, ended: [...cleanup.ended, { ...blocker, reason: undefined, ended: { at: new Date().toISOString(), by: 'user', result } }], blockers: cleanup.blockers.filter(b => b !== blocker) };
    return result;
  };
  const tree = (): RuntimeTree | undefined => { const now = jobNow(); return now ? { job: now, ...(cleanup?.ended.length ? { helpers: cleanup.ended } : {}), ...(cleanup?.blockers.length ? { blockers: cleanup.blockers } : {}), ...(checkedAt ? { checkedAt } : {}), ...(atExit ? { atExit } : {}), ...(endedJob ? { endedJob: true } : {}) } : undefined; };
  const currentIdentity = (): OwnedProcessIdentity | undefined => (!closed && !exitSeen() ? identity : undefined);
  trackProcess(child, () => { void close().catch(() => undefined); }, custodyActionId);
  const confirmedJobEnd = () => closed && endedJob && (endedEmpty || atExit?.live === 0) && !atExit?.live && !atExit?.survivors?.length;
  return { close, exited, identify, own, adopt, end, endMember, tree, isClosed: () => closed, cleanupCause, currentIdentity, confirmedJobEnd };
}
