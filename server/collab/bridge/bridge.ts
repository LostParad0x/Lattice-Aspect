import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { BridgeFileState, BridgeFileView, BridgeNotice, BridgePauseOption, BridgePauseReason, BridgeSnapshot, BridgeStatus, LocalChoice, PathCollision, PathRefusal, PreservedVersion } from '../../../shared/collab/bridge.js';
import { LIVE_EDIT_MAX_BYTES, type ConflictOrigin, type ConflictProposal, type DocActor, type DocumentId, type TextFormat } from '../../../shared/collab/documents.js';
import { isInside } from '../../lib/paths.js';
import { bytesHash, decodeFile, encodeFile, localWorkProposal, reconcileExternal, textHash } from './docs-adapter.js';
import { acquireStateLock, type StateLock } from './lock.js';
import { checkProjectPath, detectCaseInsensitive, ensureFolders, mappingCollisions, pathKey, resolveInRoot, type ResolveContext } from './paths.js';
import { nodeFs, systemClock, type ArtifactReport, type Clock, type DocumentPort, type DocumentView, type ExternalChange, type FileIdentity, type FsPort, type ProjectChange, type SubmitResult, type WatchHandle } from './ports.js';
import { stableRead, type StableRead } from './stable-read.js';
import { BridgeStore, DEFAULT_SIDE_STORE, SideStoreFull, type BridgeRecord, type HeldState, type MoveStep, type OpIntent, type SideStoreLimits } from './store.js';

/** A stable read with content: `bytes` is null for a file too large to hold in memory (hashed as a stream). */
type Content = Extract<StableRead, { kind: 'content' }>;

/**
 * The disk bridge (package 4B; BRIEF 7.2, 7.3, 8.3, A02, A10, A12; ARCHITECTURE.md decision 14). It ties one local
 * checkout folder to a shared project's documents, in the service, where the files are:
 *
 * - attaching a folder compares each mapped file with the project's version by content hash; identical files attach
 *   silently, differing local files are kept as preserved local versions with a choice, files the project has are
 *   written, and files only the folder has are left alone and listed. Attaching overwrites nothing and runs nothing;
 * - a recursive watcher, debounced per path, followed by a stable complete read, notices external saves; they are
 *   reconciled with 4A's pure functions against the baseline text and the document, and submitted as the local person's
 *   change with origin `external-tool`, or kept as a conflict proposal, never dropped;
 * - accepted document changes are written with the repository's durable write in the file's own encoding and newline
 *   style, after an intent is recorded, so the bridge recognises its own writes by hash and never loops;
 * - a periodic rescan by hash (hashing only when size or modification time changed) catches missed notifications, and a
 *   jump in the clock (sleep and resume) triggers one;
 * - a missing or replaced root, or a base that does not match, pauses everything until the person resolves it.
 *
 * Work for one path is serialised; different paths proceed independently. Nothing blocks the event loop: all file work
 * is async, and the durable write waits between rename retries on a timer.
 */

export interface BridgeTiming {
  /** Quiet time after the last notification for a path before it is read. */
  debounceMs: number;
  settleMs: number;
  readRetries: number;
  lockRetries: number;
  lockBackoffMs: number;
  /** How long to wait before reading again a file that was locked or kept changing. */
  retryMs: number;
  /** The safety-net rescan of mapped files. */
  rescanMs: number;
  /** How often the bridge looks at the clock and the root. */
  tickMs: number;
  /** A clock that moved this much more than a tick (the machine slept) triggers a rescan. */
  jumpMs: number;
  /** The format guard's memory: a rewrite undone and redone inside this window stops the file. */
  cycleWindowMs: number;
  /**
   * The one constant for emptied files: a file found empty where it last held content is taken as emptied only when it is
   * still empty this long after it was first seen empty. An editor that truncates and then writes (some take well over
   * the half second the first fix pass waited) is otherwise submitted as an empty document and then as its full text.
   * The wait is a timer, not a sleep inside the file's work, and content arriving meanwhile cancels it.
   */
  emptySettleMs: number;
}

export const DEFAULT_TIMING: BridgeTiming = {
  debounceMs: 75, settleMs: 40, readRetries: 8, lockRetries: 6, lockBackoffMs: 25, retryMs: 2_000,
  rescanMs: 60_000, tickMs: 5_000, jumpMs: 30_000, cycleWindowMs: 120_000, emptySettleMs: 2_000,
};

/** A temporary name beside a file, within the pattern the watcher ignores: ".<name>.aos-bridge[-<use>]-<hex>.tmp". */
const tempNameFor = (file: string, use?: string): string => path.join(path.dirname(file), `.${path.basename(file)}.aos-bridge-${use ? `${use}-` : ''}${randomBytes(4).toString('hex')}.tmp`);

/** SHA-256 of no bytes: a file that is empty. */
const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export interface DiskBridgeOptions {
  /** The checkout folder. */
  root: string;
  /** Project-relative path (forward slashes) to the document it shows. */
  mapping: ReadonlyMap<string, DocumentId> | Readonly<Record<string, DocumentId>>;
  documents: DocumentPort;
  /** The folder the bridge keeps its record and side store in; the caller names it (normally under the app's data). */
  stateDir: string;
  /** The local person on this device: the author of every external save. */
  actor: DocActor;
  /** The branch or base this folder is on and the one the project expects; another package reads them from Git. */
  base?: { local: string | null; project: string | null };
  clock?: Clock;
  fs?: FsPort;
  timing?: Partial<BridgeTiming>;
  /** At most this many files only the folder has are listed (A02). */
  maxExtraListed?: number;
  /** The bound on preserved versions in the side store (default 256 MiB and 2,000 versions). */
  sideStore?: Partial<SideStoreLimits>;
  /** At most this many files are read at once (default 4), so a mapping of many files cannot read them all together. */
  maxConcurrentReads?: number;
  /** How long `stop` waits for work in flight before it gives up on it and says which paths (default 10 s). */
  stopDeadlineMs?: number;
}

/** What `stop` reports: the paths whose work had not ended by the deadline. Their timers and watchers are closed anyway. */
export interface StopReport { abandoned: string[] }

class Stopped extends Error { constructor() { super('the bridge stopped'); } }

/** The one rule refused a send (4B.md, "Fix pass 3"): thrown rather than sending, so a path that forgets to check fails loudly. */
export class LeakRefused extends Error {
  readonly code = 'BRIDGE_LEAK_REFUSED';
  readonly path: string;
  readonly why: string;
  constructor(path: string, why: string) { super(`content of ${path} would have left the disk: ${why}`); this.path = path; this.why = why; }
}

/** Lets the bridge's own stop pass through a catch that otherwise handles a file-system error. */
const passStop = (error: unknown): void => { if (error instanceof Stopped) throw error; };
const errCode = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? 'error';
/**
 * A file id of 0, empty or absent is unknown (some volumes report 0 for every file), never equal to anything: two such
 * ids prove nothing, and nothing is ever deleted on the strength of them.
 */
const knownId = (id: FileIdentity): boolean => typeof id.ino === 'string' && id.ino !== '' && id.ino !== '0';
const sameFile = (a: FileIdentity, b: FileIdentity): boolean => knownId(a) && knownId(b) && a.dev === b.dev && a.ino === b.ino;
/** Bridge operations in progress at once, at most: each holds an intent in the record, which is written on every change. */
const MAX_OPS = 64;

type ProposalInput = { path: string; actor: DocActor; proposal: ConflictProposal };
type ProposalResult = { status: 'recorded' | 'refused'; reason?: string };
/** The three ways content leaves the disk for the project; each goes through `send`, and only there. */
type Outbound =
  | { kind: 'external-change'; change: ExternalChange }
  | { kind: 'proposal'; input: ProposalInput }
  | { kind: 'artifact'; report: ArtifactReport };

/**
 * The file-system calls that change something. Once `stop` has begun each of them refuses, so work it gave up on (a call
 * that never returned, then returns later) can write nothing: not into the folder and not into the bridge's own record.
 */
const MUTATING = ['writeDurable', 'rename', 'link', 'createExclusive', 'remove', 'mkdir', 'mkdirOne'] as const;
function guarded(base: FsPort, stopped: () => boolean): FsPort {
  const out = { ...base } as FsPort;
  for (const name of MUTATING) {
    const fn = base[name] as (...args: unknown[]) => Promise<void>;
    (out as unknown as Record<string, unknown>)[name] = (...args: unknown[]): Promise<void> => (stopped() ? Promise.reject(new Stopped()) : fn.apply(base, args));
  }
  return out;
}

/** The temporary names the bridge writes (".<name>.aos-bridge-<random>.tmp") and the app's own (".<name>.aos-<random>.tmp"). */
const TEMP_RE = /^\..*\.aos-[A-Za-z0-9-]+\.tmp$/;
/** The bridge's temporaries that can hold a person's file (a delete's move aside, a rename's middle step) or a projection. */
const LEFTOVER_RE = /^\.(.+)\.aos-bridge-(del|swap|w)-[0-9a-f]{8}\.tmp$/;
/** The queue key every rename and delete from the project also holds, so they run one at a time in the order they came. */
const STRUCTURE = '\0structure';
const EXTERNAL_ORIGIN = 'external-tool';
const FALLBACK_FORMAT: TextFormat = { encoding: 'utf-8', newline: 'lf', finalNewline: true, indentation: { kind: 'none', width: null } };
const HELD_CHOICES: Partial<Record<BridgeFileState, LocalChoice[]>> = {
  'dirty-local': ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'],
  'side-store-full': ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'],
  'missing-baseline': ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'],
  'baseline-mismatch': ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'],
  undecodable: ['take-project-keep-side-file', 'decide-later'],
  conflict: ['take-project-keep-side-file', 'decide-later'],
  'cycle-guarded': ['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later'],
  'proposal-pending': ['take-project-keep-side-file'],
  'missing-on-disk': ['take-project-keep-side-file'],
};

interface Live {
  state: BridgeFileState;
  detail: string | null;
  refusal: PathRefusal | null;
}

/** A rename from the project: the document, the path it is at here, and the path the project moved it to. */
interface RenameEntry { docId: DocumentId; from: string; to: string }

/** A rename that cannot replace a file. `both` is set when the file was left under both names (the undo failed too). */
type Moved = { result: 'moved' } | { result: 'exists' } | { result: 'failed'; code: string; both: boolean };

/** A write prepared inside a folder whose real path was checked: the temporary file, then a rename in that folder. */
interface WritePlan { id: string; dirReal: string; final: string; tmp: string }
type Written =
  | { kind: 'written' }
  | { kind: 'changed' }
  | { kind: 'exists' }
  /** `landed`: a file reached the place outside; `removed`: it was this write's own file and was removed again. */
  | { kind: 'escaped'; landed: boolean; removed: boolean }
  /** `readOnly`: the file to replace turned out to be read-only (item 10), so the rename was not retried. */
  | { kind: 'failed'; code: string; detail: string; readOnly?: boolean };

export class DiskBridge {
  private readonly fsp: FsPort;
  /** The file-system port without the stop guard: only for the state folder's lock, which `stop` must still release. */
  private readonly rawFs: FsPort;
  private readonly clock: Clock;
  private readonly timing: BridgeTiming;
  /** What the bridge reads from the project. The calls that send something are not on it: only `send` reaches them. */
  private readonly docs: Pick<DocumentPort, 'current' | 'subscribe'>;
  /** The document port as given. `send` is the one place that uses it, so every way out passes the one rule. */
  private readonly outbound: DocumentPort;
  /** Start, resume and stop run one at a time in the order called; `startInFlight` is the one start a concurrent call joins. */
  private lifecycle: Promise<unknown> = Promise.resolve();
  private startInFlight: Promise<BridgeSnapshot> | null = null;
  private stopInFlight: Promise<StopReport> | null = null;
  /** Bumped by pause and stop: a start or resume still under way then opens no watcher, subscription or timer. */
  private activation = 0;
  private lock: StateLock | null = null;
  private notice: BridgeNotice | null = null;
  /** Pairs of names left for one file whose identity could not be told (file id 0): kept and listed, never deleted. */
  private readonly twoNames = new Set<string>();
  private readonly mapping = new Map<string, DocumentId>();
  private readonly byKey = new Map<string, string>();
  private readonly live = new Map<string, Live>();
  private readonly lastSeen = new Map<string, { size: number; mtimeMs: number }>();
  private readonly debounce = new Map<string, unknown>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly timers = new Set<unknown>();
  private readonly sleepers = new Set<() => void>();
  private readonly cycles = new Map<string, { kind: 'e' | 'p'; from: string; to: string; at: number }[]>();
  private readonly listeners = new Set<(s: BridgeSnapshot) => void>();
  private readonly settleWaiters: (() => void)[] = [];
  private store!: BridgeStore;
  private ctx!: ResolveContext;
  private rootGiven: string;
  private stateDir: string;
  private base: { local: string | null; project: string | null };
  private watcher: WatchHandle | null = null;
  private unsubscribe: (() => void) | null = null;
  private tickTimer: unknown = null;
  private status: BridgeStatus = 'idle';
  private pauseState: { reason: BridgePauseReason; detail: string | null } | null = null;
  private collisions: PathCollision[] = [];
  private extraLocal: string[] = [];
  private extraTruncated = false;
  private lastTick = 0;
  private lastRescan = 0;
  private busy = 0;
  private stopped = false;
  private watchersOpen = 0;
  private rescanQueued = false;
  private reading = 0;
  private readonly readWaiters: (() => void)[] = [];
  /**
   * Renames from the project waiting because their target is still another document's. Each closes when that document
   * moves away or is deleted, when its own document is renamed again or deleted, or when the waiting renames form a cycle
   * (then all of them are carried out together as one permutation).
   */
  private readonly pendingRenames = new Map<DocumentId, { from: string; to: string }>();
  /** The paths each queued job holds, so `stop` can say which it gave up on. */
  private readonly running = new Map<Promise<void>, string[]>();
  /** Paths whose emptied-file wait has run out: the look it triggers may take the empty file as emptied. */
  private readonly emptyDue = new Set<string>();
  private recovered = false;

  private readonly opts: DiskBridgeOptions;

  constructor(opts: DiskBridgeOptions) {
    this.opts = opts;
    this.rawFs = opts.fs ?? nodeFs;
    this.fsp = guarded(this.rawFs, () => this.stopped);
    this.clock = opts.clock ?? systemClock;
    this.timing = { ...DEFAULT_TIMING, ...opts.timing };
    this.outbound = opts.documents;
    this.docs = { current: (id) => opts.documents.current(id), subscribe: (l) => opts.documents.subscribe(l) };
    this.rootGiven = path.resolve(opts.root);
    this.stateDir = path.resolve(opts.stateDir);
    this.base = opts.base ?? { local: null, project: null };
    const entries = opts.mapping instanceof Map ? [...opts.mapping] : Object.entries(opts.mapping);
    for (const [p, docId] of entries) this.mapping.set(p, docId);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Lifecycle

  /**
   * Loads the record, checks the root and the base, attaches or reconciles every mapped file, then starts watching.
   * Idempotent and serialised with `resume` and `stop` (third fix pass, item 2): a call while a start is under way returns
   * that same start, and a call once it has run returns the current snapshot.
   */
  start(): Promise<BridgeSnapshot> {
    if (this.startInFlight) return this.startInFlight;
    if (this.status !== 'idle' || this.stopped) return Promise.resolve(this.snapshot());
    // Claimed at once, so a second call in the same tick joins this one instead of starting again. The generation is taken
    // now, at the call: a pause or stop called after it wins even though this start runs later.
    this.status = 'attaching';
    const gen = this.activation;
    const run = this.serial(() => this.doStart(gen));
    this.startInFlight = run;
    void run.finally(() => { if (this.startInFlight === run) this.startInFlight = null; }).catch(() => undefined);
    return run;
  }

  /** Runs lifecycle work one call at a time, in the order called. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(fn, fn);
    this.lifecycle = run.catch(() => undefined);
    return run;
  }

  private async doStart(gen: number): Promise<BridgeSnapshot> {
    try { return await this.startOnce(gen); } catch (error) {
      // A stop that came during the start ends it quietly: the snapshot says stopped.
      if (error instanceof Stopped || this.stopped) return this.snapshot();
      if (this.status === 'attaching') this.status = 'idle';
      throw error;
    }
  }

  private async startOnce(gen: number): Promise<BridgeSnapshot> {
    // Paused or stopped since `start` was called: that state stands. A paused bridge with no record yet starts on resume.
    if (this.stopped || gen !== this.activation) return this.snapshot();
    this.status = 'attaching';
    let stateReal = this.stateDir;
    try { await this.fsp.mkdir(this.stateDir); stateReal = await this.fsp.realpath(this.stateDir); } catch (error) { passStop(error); /* reported when the record is written */ }
    // One bridge per state folder (item 9): a second refuses with a coded error before it reads or writes anything. Taken
    // before the root is looked at, so a bridge paused because its folder is missing still holds its state folder.
    if (!this.lock) {
      const lock = await acquireStateLock(this.rawFs, this.stateDir).catch((error: unknown) => { this.status = 'idle'; throw error; });
      // A stop that came while the lock was taken: let it go again, nothing else is opened.
      if (this.stopped) { await lock.release(); return this.snapshot(); }
      this.lock = lock;
    }
    let rootReal: string;
    try { rootReal = await this.fsp.realpath(this.rootGiven); } catch {
      this.pauseWith('root-missing', null);
      return this.snapshot();
    }
    this.store = new BridgeStore(this.fsp, this.stateDir, rootReal, (ms) => this.sleep(ms), { ...DEFAULT_SIDE_STORE, ...this.opts.sideStore });
    const loaded = await this.store.load();
    if (loaded.unreadable) {
      this.notice = { kind: 'records-unreadable', detail: loaded.unreadable.detail, setAside: loaded.unreadable.setAside };
      if (loaded.unreadable.setAside === null) {
        // The unread record could not be kept aside, so writing a new one would lose it: nothing runs until the person
        // looks (resume starts again from the beginning).
        this.store = undefined as unknown as BridgeStore;
        this.pauseWith('requested', `${loaded.unreadable.detail} It could not be set aside, so the bridge has not started.`);
        return this.snapshot();
      }
    } else if (loaded.foreign) {
      this.notice = { kind: 'records-from-another-folder', detail: `The bridge's records were for ${loaded.foreign.root}. They were set aside, and nothing was changed on disk.`, setAside: loaded.foreign.setAside };
    }
    // Copies no record names are listed for the person (item 4), never deleted on the strength of that absence.
    await this.store.reconcilePreserved();
    const caseInsensitive = await detectCaseInsensitive(this.fsp, rootReal);
    this.ctx = { fsp: this.fsp, rootReal, caseInsensitive, excluded: isInside(rootReal, stateReal) ? [stateReal] : [] };
    this.indexMapping();
    const rootCheck = await this.checkRoot(true);
    if (rootCheck) { this.pauseWith(rootCheck.reason, rootCheck.detail); return this.snapshot(); }
    if (this.baseMismatch()) { this.pauseWith('base-mismatch', `This folder is on ${this.base.local ?? 'an unknown base'}; the project is on ${this.base.project ?? 'an unknown base'}.`); return this.snapshot(); }
    // A pause that came during the start wins: nothing is opened.
    if (gen !== this.activation) return this.snapshot();
    await this.runActive(gen);
    return this.snapshot();
  }

  /** Pauses the bridge: no reads, writes or submissions until `resume`. A start or resume still under way opens nothing. */
  pause(reason: BridgePauseReason = 'requested', detail: string | null = null): void {
    if (this.stopped) return;
    this.activation++;
    this.pauseWith(reason, detail);
  }

  /**
   * Resumes after a pause with a full reconcile by hash. `acceptRoot` confirms a replaced root folder as the checkout;
   * `base` gives the folder's base again after the person switched it; `allowBaseMismatch` carries on regardless.
   * Serialised with `start` and `stop`, and idempotent: two resumes at once start the bridge once, and a resume of a
   * running bridge returns its snapshot.
   */
  resume(input: { acceptRoot?: boolean; base?: { local: string | null; project: string | null }; allowBaseMismatch?: boolean } = {}): Promise<BridgeSnapshot> {
    if (this.stopped) return Promise.reject(new Error('the bridge has stopped'));
    if (this.startInFlight && this.status === 'attaching') return this.startInFlight;
    // Taken at the call, so a pause called after this resume wins (see `start`).
    const gen = this.activation;
    return this.serial(() => this.doResume(input, gen));
  }

  private async doResume(input: { acceptRoot?: boolean; base?: { local: string | null; project: string | null }; allowBaseMismatch?: boolean }, gen: number): Promise<BridgeSnapshot> {
    if (this.stopped || gen !== this.activation) return this.snapshot();
    if (input.base) this.base = input.base;
    if (this.status === 'running') return this.snapshot();
    if (!this.store) {
      // The root was missing at start: start again from the beginning, inside this same serialised call.
      this.status = 'idle';
      this.pauseState = null;
      return this.doStart(gen);
    }
    try { return await this.resumeOnce(input, gen); } catch (error) {
      if (error instanceof Stopped || this.stopped) return this.snapshot();
      throw error;
    }
  }

  private async resumeOnce(input: { acceptRoot?: boolean; allowBaseMismatch?: boolean }, gen: number): Promise<BridgeSnapshot> {
    if (input.acceptRoot) {
      let found: { real: string; dev: number; ino: number } | null = null;
      try {
        const real = await this.fsp.realpath(this.rootGiven);
        const st = await this.fsp.stat(real);
        found = { real, dev: st.dev, ino: st.ino };
      } catch { /* still missing: checkRoot says so */ }
      if (found) {
        const before = { rootReal: this.ctx.rootReal, identity: this.store.rootIdentity };
        this.ctx.rootReal = found.real;
        this.store.rootIdentity = { dev: found.dev, ino: found.ino };
        // The versions set aside in the old folder may be the only copies of the person's unshared work (the old folder
        // is gone or replaced). Each is placed beside its file in the confirmed folder first; the folder is taken only
        // once every one of them is safe on disk there, and otherwise nothing changes and the pause says why.
        const unsafe = await this.placeKeptCopies();
        if (unsafe.length) {
          this.ctx.rootReal = before.rootReal;
          this.store.rootIdentity = before.identity;
          this.pauseWith('root-changed', `Your kept versions of ${unsafe.join(', ')} could not be placed in the new folder, so it was not taken. Nothing was lost.`);
          return this.snapshot();
        }
        // What was recorded described the old folder's files. The confirmed folder is attached afresh: files it lacks are
        // written, files that differ are kept as local work.
        const dropped: (PreservedVersion | null)[] = [];
        for (const [p, rec] of [...this.store.records]) {
          dropped.push(rec.held?.preserved ?? null);
          if (!rec.mapped) { this.store.records.delete(p); continue; }
          Object.assign(rec, { diskHash: null, textHash: null, revision: null, epoch: null, origin: null, pending: null, held: null, projected: null });
        }
        // Intents named the old folder's files; they are not acted on in this one.
        this.store.ops.clear();
        this.live.clear();
        this.lastSeen.clear();
        await this.store.save();
        for (const kept of dropped) await this.dropCopy(kept);
      }
    }
    const rootCheck = await this.checkRoot(false);
    if (rootCheck) { this.pauseWith(rootCheck.reason, rootCheck.detail); return this.snapshot(); }
    if (this.baseMismatch() && !input.allowBaseMismatch) { this.pauseWith('base-mismatch', this.pauseState?.detail ?? null); return this.snapshot(); }
    if (gen !== this.activation) return this.snapshot();
    this.pauseState = null;
    await this.runActive(gen);
    return this.snapshot();
  }

  /**
   * Closes the watcher, every timer and the subscription, wakes every sleeper so work in flight ends, and waits for it
   * up to `stopDeadlineMs`. Work still running then (a file-system call that never returns, say) is given up on: its
   * paths are reported, and nothing the bridge owns stays open. From the moment `stop` begins no file-system call that
   * changes anything is made (the guarded port refuses it, also for the record and the side store), every loop and
   * retry ends at its next step, and no timer is started. A multi-step file operation cut short this way was recorded as
   * an intent before its first step, so the next start puts it right (`recover`). Idempotent: a second call returns the
   * first one's report. A start or resume under way opens nothing after this, and the state folder's lock is let go.
   */
  stop(): Promise<StopReport> {
    this.stopInFlight ??= this.doStop();
    return this.stopInFlight;
  }

  private async doStop(): Promise<StopReport> {
    this.stopped = true;
    this.activation++;
    this.status = 'stopped';
    this.closeActive();
    for (const wake of [...this.sleepers]) wake();
    this.sleepers.clear();
    for (const wake of this.readWaiters.splice(0)) wake();
    const jobs: Promise<unknown>[] = [...this.running.keys()];
    if (this.startInFlight) jobs.push(this.startInFlight);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => { deadline = setTimeout(() => resolve('timeout'), this.opts.stopDeadlineMs ?? 10_000); });
    const outcome = await Promise.race([Promise.allSettled(jobs).then(() => 'done' as const), timedOut]);
    clearTimeout(deadline);
    const abandoned = outcome === 'timeout' ? [...new Set([...this.running.values()].flat())].filter((p) => !p.startsWith('\0')).sort() : [];
    for (const t of this.timers) this.clock.clearTimeout(t);
    this.timers.clear();
    this.debounce.clear();
    const lock = this.lock;
    this.lock = null;
    await lock?.release().catch(() => undefined);
    // Nothing more will happen: whoever waits for the bridge to settle is let go.
    for (const w of this.settleWaiters.splice(0)) w();
    this.emit();
    return { abandoned };
  }

  /** What is still open: for tests and the operator's health view. */
  openHandles(): { watchers: number; timers: number; subscribed: boolean } {
    return { watchers: this.watchersOpen, timers: this.timers.size, subscribed: this.unsubscribe !== null };
  }

  /** Resolves when no notification is waiting and no file work is running, or once the bridge has stopped. */
  settled(): Promise<void> {
    if (this.stopped || this.isSettled()) return Promise.resolve();
    return new Promise((resolve) => this.settleWaiters.push(resolve));
  }

  /**
   * The person discards a preserved version no record names (`snapshot().unclaimed`): the only way such a version is
   * ever deleted. True when it went.
   */
  async discardUnclaimed(hash: string): Promise<boolean> {
    if (!this.store || this.stopped) return false;
    const gone = await this.store.discardUnclaimed(hash);
    this.emit();
    return gone;
  }

  onChange(listener: (s: BridgeSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  snapshot(): BridgeSnapshot {
    const files: BridgeFileView[] = [];
    const paths = new Set([...this.mapping.keys(), ...(this.store ? [...this.store.records.keys()] : [])]);
    for (const p of [...paths].sort()) {
      const rec = this.store?.records.get(p);
      const live = this.live.get(p);
      const docId = this.mapping.get(p) ?? rec?.docId;
      if (!docId) continue;
      const held = rec?.held ?? null;
      const state: BridgeFileState = live?.refusal ? 'refused' : held?.state ?? live?.state ?? 'awaiting-project';
      files.push({
        path: p, docId, state,
        detail: (live?.refusal ? live.detail : held?.detail ?? live?.detail) ?? null,
        revision: rec?.revision ?? null,
        diskHash: rec?.diskHash ?? null,
        preserved: held?.preserved ?? null,
        choices: held && !live?.refusal ? HELD_CHOICES[held.state] ?? [] : [],
        proposalId: held?.proposalId ?? null,
        refusal: live?.refusal ?? null,
      });
    }
    const pause = this.pauseState ? { reason: this.pauseState.reason, detail: this.pauseState.detail, options: pauseOptions(this.pauseState.reason) } : null;
    return {
      status: this.status, pause, files, extraLocal: [...this.extraLocal], extraTruncated: this.extraTruncated, collisions: [...this.collisions], caseInsensitive: this.ctx?.caseInsensitive ?? false,
      unclaimed: this.store ? this.store.unclaimedList() : [], notice: this.notice,
    };
  }

  /** A full reconcile of every mapped file by hash (the safety net, sleep and resume, and resume after a pause). */
  async rescan(): Promise<void> {
    if (this.status !== 'running') return;
    this.lastRescan = this.clock.now();
    const rootCheck = await this.checkRoot(false);
    if (rootCheck) { this.pauseWith(rootCheck.reason, rootCheck.detail); return; }
    const listings = new Map<string, string[]>();
    await Promise.all([...this.mapping.keys()].map((p) => this.enqueue(p, () => this.checkFile(p, { listings, cheap: true }))));
  }

  /** The person's choice for local work the bridge kept (BRIEF 3.1, 7.3). */
  async resolveLocal(p: string, choice: LocalChoice): Promise<BridgeFileView | null> {
    if (this.status !== 'running') throw new Error('the bridge is not running');
    await this.enqueue(p, () => this.applyChoice(p, choice));
    return this.snapshot().files.find((f) => f.path === p) ?? null;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals: lifecycle

  private indexMapping(): void {
    this.byKey.clear();
    for (const p of this.mapping.keys()) this.byKey.set(pathKey(p, this.ctx.caseInsensitive), p);
    this.collisions = mappingCollisions([...this.mapping.keys()], this.ctx.caseInsensitive);
  }

  private baseMismatch(): boolean {
    return this.base.local !== null && this.base.project !== null && this.base.local !== this.base.project;
  }

  private pauseWith(reason: BridgePauseReason, detail: string | null): void {
    this.closeActive();
    this.status = this.stopped ? 'stopped' : 'paused';
    this.pauseState = { reason, detail };
    this.emit();
  }

  private closeActive(): void {
    if (this.watcher) { try { this.watcher.close(); } catch { /* already closed */ } this.watcher = null; this.watchersOpen--; }
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const t of this.debounce.values()) this.untrack(t);
    this.debounce.clear();
    this.emptyDue.clear();
    this.rescanQueued = false;
    if (this.tickTimer) { this.untrack(this.tickTimer); this.tickTimer = null; }
    // The timers just cleared were what a caller of `settled()` may be waiting on (item 7).
    this.wakeSettled();
  }

  private async runActive(gen: number): Promise<void> {
    // File operations a kill or a stop cut short are put right before anything else looks at the folder: once, when the
    // bridge first runs, since on a later resume work paused mid-operation may still be in flight.
    if (!this.recovered) { this.recovered = true; await this.recover(); }
    // A pause or stop that came meanwhile wins: nothing is opened (item 2). The steps below run with no wait between them.
    if (this.stopped || gen !== this.activation) return;
    this.status = 'running';
    this.lastTick = this.clock.now();
    this.lastRescan = this.lastTick;
    // Subscribe and watch before the first pass, so nothing that happens during it is missed; the per-path queue keeps
    // the pass and the notifications in order.
    this.unsubscribe = this.docs.subscribe((change) => this.onProjectChange(change));
    this.openWatcher();
    this.scheduleTick();
    const listings = new Map<string, string[]>();
    await Promise.all([...this.mapping.keys()].map((p) => this.enqueue(p, () => this.checkFile(p, { listings, cheap: false }))));
    await this.listExtras();
    this.emit();
  }

  /** Returns a reason to pause when the root is gone or is another folder than the one recorded. */
  private async checkRoot(first: boolean): Promise<{ reason: BridgePauseReason; detail: string | null } | null> {
    let real: string;
    let st;
    try { real = await this.fsp.realpath(this.rootGiven); st = await this.fsp.stat(real); } catch { return { reason: 'root-missing', detail: this.rootGiven }; }
    if (!st.isDirectory()) return { reason: 'root-missing', detail: this.rootGiven };
    if (real !== this.ctx.rootReal) return { reason: 'root-changed', detail: `The folder now leads to ${real}.` };
    const identity = { dev: st.dev, ino: st.ino };
    if (!this.store.rootIdentity) {
      this.store.rootIdentity = identity;
      if (first) await this.store.save().catch(() => undefined);
      return null;
    }
    if (this.store.rootIdentity.dev !== identity.dev || this.store.rootIdentity.ino !== identity.ino) return { reason: 'root-changed', detail: 'The folder was replaced by another one with the same name.' };
    return null;
  }

  private openWatcher(): void {
    try {
      this.watcher = this.fsp.watch(this.ctx.rootReal, (event, filename) => this.onWatch(event, filename));
      this.watchersOpen++;
      this.watcher.on('error', () => { void this.onWatcherError(); });
    } catch {
      // Without a watcher the periodic rescan still finds changes, only later.
      this.watcher = null;
    }
  }

  private async onWatcherError(): Promise<void> {
    if (this.status !== 'running') return;
    const rootCheck = await this.checkRoot(false);
    if (rootCheck) { this.pauseWith(rootCheck.reason, rootCheck.detail); return; }
    // The watcher died for another reason: open a new one and rescan for what it missed.
    if (this.watcher) { try { this.watcher.close(); } catch { /* closed */ } this.watcher = null; this.watchersOpen--; }
    this.openWatcher();
    await this.rescan();
  }

  private scheduleTick(): void {
    this.tickTimer = this.track(() => {
      this.tickTimer = null;
      void this.tick();
    }, this.timing.tickMs);
  }

  private async tick(): Promise<void> {
    if (this.status !== 'running') return;
    const now = this.clock.now();
    const jumped = now - this.lastTick > this.timing.tickMs + this.timing.jumpMs;
    this.lastTick = now;
    try {
      if (jumped || now - this.lastRescan >= this.timing.rescanMs) await this.rescan();
      else {
        const rootCheck = await this.checkRoot(false);
        if (rootCheck) this.pauseWith(rootCheck.reason, rootCheck.detail);
      }
    } catch { /* a failed pass is retried at the next tick */ }
    if (this.status === 'running' && !this.tickTimer) this.scheduleTick();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals: timers, queues, sleeping

  private track(fn: () => void, ms: number): unknown {
    // Work given up on by `stop` may still ask for a timer; none is started, so nothing it would run can follow.
    if (this.stopped) return null;
    const handle: unknown = this.clock.setTimeout(() => { this.timers.delete(handle); fn(); }, ms);
    this.timers.add(handle);
    return handle;
  }

  private untrack(handle: unknown): void {
    this.clock.clearTimeout(handle);
    this.timers.delete(handle);
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopped) return Promise.reject(new Stopped());
    return new Promise((resolve, reject) => {
      const wake = () => { this.sleepers.delete(wake); reject(new Stopped()); };
      this.sleepers.add(wake);
      this.track(() => { this.sleepers.delete(wake); if (this.stopped) reject(new Stopped()); else resolve(); }, ms);
    });
  }

  private enqueue(p: string, fn: () => Promise<void>): Promise<void> {
    return this.enqueueMany([p], fn);
  }

  /**
   * Work that holds one or more paths. It waits for the work already queued on every path it names and is registered on
   * all of them in one step, never by taking one queue while waiting inside another: a job only ever waits for jobs
   * registered before it, so two renames in opposite directions (a swap) cannot wait for each other.
   */
  private enqueueMany(paths: string[], fn: () => Promise<void>): Promise<void> {
    const held = [...new Set(paths)].sort();
    const prev = held.map((p) => this.queues.get(p) ?? Promise.resolve());
    this.busy++;
    const run: Promise<void> = Promise.all(prev).then(async () => {
      if (this.stopped || this.status !== 'running') return;
      try { await fn(); } catch (error) {
        if (error instanceof Stopped || this.stopped) return;
        const first = held.find((p) => !p.startsWith('\0'));
        if (first) this.setLive(first, 'unstable', `The bridge could not finish: ${(error as Error).message}`);
      }
    }).finally(() => {
      this.busy--;
      this.running.delete(run);
      for (const p of held) if (this.queues.get(p) === run) this.queues.delete(p);
      this.wakeSettled();
    });
    this.running.set(run, held);
    for (const p of held) this.queues.set(p, run);
    return run;
  }

  private isSettled(): boolean { return this.busy === 0 && this.debounce.size === 0; }

  private wakeSettled(): void {
    if (!this.isSettled()) return;
    for (const w of this.settleWaiters.splice(0)) w();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals: notifications

  private onWatch(_event: string, filename: string | null): void {
    if (this.status !== 'running') return;
    if (filename === null || filename === '') { this.queueRescan(); return; }
    const rel = filename.split(path.sep).join('/');
    const name = rel.slice(rel.lastIndexOf('/') + 1);
    if (TEMP_RE.test(name)) return;
    const abs = path.join(this.ctx.rootReal, rel);
    if (this.ctx.excluded.some((d) => isInside(d, abs))) return;
    const key = pathKey(rel, this.ctx.caseInsensitive);
    const exact = this.byKey.get(key);
    if (exact) { this.schedule(exact); return; }
    // A folder renamed, removed or created: every mapped file under it is looked at again.
    const prefix = `${key}/`;
    for (const [k, p] of this.byKey) if (k.startsWith(prefix)) this.schedule(p);
  }

  private queueRescan(): void {
    if (this.rescanQueued) return;
    this.rescanQueued = true;
    const t = this.track(() => { this.debounce.delete('\0rescan'); this.rescanQueued = false; void this.rescan().finally(() => this.wakeSettled()); }, this.timing.debounceMs);
    this.debounce.set('\0rescan', t);
  }

  /** Debounced and coalesced per path: a burst of notifications (save-by-rename, duplicates) becomes one read. */
  private schedule(p: string, ms = this.timing.debounceMs): void {
    if (this.stopped) return;
    const prev = this.debounce.get(p);
    if (prev) this.untrack(prev);
    const t = this.track(() => {
      this.debounce.delete(p);
      void this.enqueue(p, () => this.checkFile(p, { cheap: false }));
    }, ms);
    this.debounce.set(p, t);
  }

  private onProjectChange(change: ProjectChange): void {
    if (this.status !== 'running') return;
    if (change.kind === 'change') {
      const p = this.pathOf(change.docId);
      if (p) void this.enqueue(p, () => this.project(p, {}));
    } else if (change.kind === 'delete') {
      void this.enqueueMany([change.path, STRUCTURE], () => this.projectDelete(change.path, change.docId));
    } else if (change.from !== change.to) {
      void this.enqueueMany([change.from, change.to, STRUCTURE], () => this.projectRename(change.from, change.to, change.docId));
    }
  }

  private pathOf(docId: DocumentId): string | null {
    for (const [p, d] of this.mapping) if (d === docId) return p;
    return null;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals: per-file state

  private setLive(p: string, state: BridgeFileState, detail: string | null = null, refusal: PathRefusal | null = null): void {
    this.live.set(p, { state, detail, refusal });
    this.emit();
  }

  private emit(): void {
    if (!this.listeners.size) return;
    const s = this.snapshot();
    for (const l of this.listeners) { try { l(s); } catch { /* a listener's fault is its own */ } }
  }

  private record(p: string): BridgeRecord {
    let rec = this.store.records.get(p);
    if (!rec) {
      rec = this.blank(p, this.mapping.get(p)!);
      this.store.records.set(p, rec);
    }
    return rec;
  }

  /**
   * Holds a file until the person or the project settles it, setting aside the bytes read when asked. A file too large
   * to hold in memory is not copied: its hash and size are recorded and it stays where it is, untouched. When the side
   * store is full, nothing is copied either and the state says so; the file is still never written over while held. A
   * preserved version replaced by a newer one is dropped.
   */
  private async hold(rec: BridgeRecord, state: BridgeFileState, detail: string | null, preserve: { read: Content; why: PreservedVersion['why'] } | null, proposalId: string | null = null): Promise<void> {
    const before = rec.held?.preserved ?? null;
    let preserved = before;
    if (preserve) {
      const { read, why } = preserve;
      if (read.bytes === null) preserved = { hash: read.hash, size: read.size, at: this.clock.now(), why, sideFile: null, stored: false };
      else {
        try {
          const hash = await this.store.putPreserved(read.bytes);
          preserved = { hash, size: read.size, at: this.clock.now(), why, sideFile: null, stored: true };
        } catch (error) {
          if (!(error instanceof SideStoreFull)) throw error;
          state = 'side-store-full';
          detail = `${detail ? `${detail} ` : ''}The space kept for set-aside versions is full, so this version was not copied; the file is left exactly as it is.`;
          preserved = { hash: read.hash, size: read.size, at: this.clock.now(), why, sideFile: null, stored: false };
        }
      }
    }
    const held: HeldState = { state, detail, preserved, proposalId: proposalId ?? rec.held?.proposalId ?? null, later: rec.held?.later ?? false };
    rec.held = held;
    rec.updatedAt = this.clock.now();
    await this.store.save();
    if (before?.stored && before.hash !== preserved?.hash) await this.store.dropPreserved(before.hash);
    this.live.delete(rec.path);
    this.emit();
  }

  /**
   * Ends a hold whose file is safe: the disk holds what the project has (a versioned-only file equal to the project's
   * version), or the file came back after it was removed. Its preserved copy goes with it.
   */
  private async release(rec: BridgeRecord): Promise<void> {
    const kept = rec.held?.preserved ?? null;
    rec.held = null;
    await this.store.save();
    await this.dropCopy(kept);
  }

  /**
   * Drops a preserved copy once the record that named it is saved without it. Called exactly where a hold ends with the
   * person's content safe: on disk at its path (a hold never writes over the file, and each change to a held file
   * replaces its copy, so the copy is never newer than the disk), accepted by the project, written beside the file as a
   * side file, or removed from the folder by the person themselves (the bridge does not keep a second recycle bin). The
   * store keeps the copy if any other record still names the same bytes.
   */
  private async dropCopy(kept: PreservedVersion | null | undefined): Promise<void> {
    if (kept?.stored) await this.store.dropPreserved(kept.hash);
  }

  private blank(p: string, docId: DocumentId): BridgeRecord {
    return { path: p, docId, diskHash: null, textHash: null, revision: null, epoch: null, format: null, origin: null, pending: null, held: null, mapped: true, updatedAt: this.clock.now(), projected: null };
  }

  /**
   * The record for a document at a path. A record made for another document, or one the project moved away from this
   * path (kept local work), says nothing about this document: it is replaced by a blank one, so the file found there is
   * attached afresh (kept as local work if it differs) and never taken as this document's baseline.
   */
  private async claim(p: string, docId: DocumentId): Promise<BridgeRecord> {
    const old = this.store.records.get(p);
    if (old && old.docId === docId && old.mapped) return old;
    const rec = this.blank(p, docId);
    this.store.records.set(p, rec);
    this.live.delete(p);
    this.lastSeen.delete(p);
    if (old) {
      await this.store.save();
      // The old hold's file is still on disk at this path; it is held again under the new record if it differs.
      await this.dropCopy(old.held?.preserved);
      await this.store.pruneBaselines(old.textHash);
    }
    return rec;
  }

  /**
   * THE RULE for content leaving the disk (4B.md, "When content may leave the disk" and "Fix pass 3"), in one place. A
   * file's content, its hash or its existence goes to the project only when one of two things holds:
   *
   * - the record's last-projected hash is present and its witness (`projected`) says the bridge itself saw THIS path hold
   *   THIS document's bytes with that hash (a projection it completed here, an attach that found the project's own bytes
   *   here, a save from here the project accepted), the record is this path's mapped record with no unfinished intent,
   *   and that witness is the one last written to disk, not only set in memory. A witness carried to another path by a
   *   rename, made for another document, or behind a `diskHash` set by anything else no longer matches, so it fails; or
   * - the person chose to contribute exactly this content (`chosen` is the hash of what they chose, and it must be the
   *   hash of what is sent).
   *
   * Returns null when the content may leave, else why not.
   */
  private leaveRefusal(rec: BridgeRecord, contentHash: string | null, chosen: string | null): string | null {
    if (chosen !== null) return contentHash !== null && chosen === contentHash ? null : 'the content is not the version the person chose to share';
    if (rec.diskHash === null) return 'the bridge has no record of having put this file here';
    const w = rec.projected;
    if (!w || w.path !== rec.path || w.docId !== rec.docId || w.diskHash !== rec.diskHash) return 'the bridge did not itself put this content at this path for this document';
    if (!rec.mapped || this.mapping.get(rec.path) !== rec.docId || this.store.records.get(rec.path) !== rec) return 'the record is not this path\'s mapped record';
    if (rec.pending) return 'an intent for this file did not finish';
    if (!this.store.isDurable(rec)) return 'the record that it was shared is not on disk yet';
    return null;
  }

  /** Whether a save of this file could leave the disk now: the same rule as `send`, asked before choosing to hold instead. */
  private mayLeave(rec: BridgeRecord): boolean { return this.leaveRefusal(rec, '', null) === null; }

  /**
   * The only door out: every call of `submitExternalChange`, `submitProposal` and `reportArtifact` is made here, after
   * `leaveRefusal`. It throws rather than send, so a caller that forgot to check fails loudly instead of leaking.
   */
  private send(rec: BridgeRecord, contentHash: string, chosen: string | null, out: { kind: 'external-change'; change: ExternalChange }): Promise<SubmitResult>;
  private send(rec: BridgeRecord, contentHash: string, chosen: string | null, out: { kind: 'proposal'; input: ProposalInput }): Promise<ProposalResult>;
  private send(rec: BridgeRecord, contentHash: string, chosen: string | null, out: { kind: 'artifact'; report: ArtifactReport }): Promise<void>;
  private async send(rec: BridgeRecord, contentHash: string, chosen: string | null, out: Outbound): Promise<unknown> {
    const why = this.leaveRefusal(rec, contentHash, chosen);
    if (why !== null) throw new LeakRefused(rec.path, why);
    switch (out.kind) {
      case 'external-change': return this.outbound.submitExternalChange(out.change);
      case 'proposal': return this.outbound.submitProposal(out.input);
      case 'artifact': return this.outbound.reportArtifact(out.report);
    }
  }

  /**
   * Records that the bridge itself saw this path hold this document's bytes (`diskHash`). Called only where that is
   * true: a completed projection, an attach that found the project's bytes, a save the project accepted, a tracked
   * versioned-only file equal to the project's version, or a save the one rule let out.
   */
  private witness(rec: BridgeRecord): void {
    rec.projected = rec.diskHash === null ? null : { path: rec.path, docId: rec.docId, diskHash: rec.diskHash };
  }

  /** The witness matches the record in memory (durability is the gate's own check). */
  private proven(rec: BridgeRecord): boolean {
    const w = rec.projected;
    return !!w && rec.diskHash !== null && w.path === rec.path && w.docId === rec.docId && w.diskHash === rec.diskHash;
  }

  /**
   * An emptied file (found empty where the bridge last recorded content): true when it may be taken as emptied now.
   * The first sight starts one wait of `emptySettleMs` and returns false; content arriving meanwhile cancels the wait
   * (`clearEmpty`); when it runs out the file is looked at again, and if it is still empty it is taken as emptied, so a
   * person who really empties a file has it submitted after that one wait.
   */
  private emptySettled(rec: BridgeRecord, read: Content): boolean {
    const p = rec.path;
    if (read.size !== 0 || rec.diskHash === null || rec.diskHash === EMPTY_HASH) { this.clearEmpty(p); return true; }
    if (this.emptyDue.has(p)) return true;
    const key = `\0empty:${p}`;
    if (!this.debounce.has(key) && !this.stopped) {
      const t = this.track(() => {
        this.debounce.delete(key);
        void this.enqueue(p, async () => {
          this.emptyDue.add(p);
          try { await this.checkFile(p, { cheap: false }); } finally { this.emptyDue.delete(p); }
        });
      }, this.timing.emptySettleMs);
      this.debounce.set(key, t);
    }
    this.setLive(p, 'unstable', 'The file was found empty. It is taken as emptied only if it stays empty.');
    return false;
  }

  private clearEmpty(p: string): void {
    const key = `\0empty:${p}`;
    const t = this.debounce.get(key);
    if (t !== undefined) { this.untrack(t); this.debounce.delete(key); }
  }

  /** Records the file on disk as in step with a document revision whose text it holds. A hold it ends is safe: the disk equals the document. */
  private async adopt(rec: BridgeRecord, read: { hash: string; size: number; mtimeMs: number }, view: DocumentView, text: string, format: TextFormat | null, origin: BridgeRecord['origin']): Promise<void> {
    const previous = rec.textHash;
    const kept = rec.held?.preserved ?? null;
    rec.textHash = await this.store.putText(text);
    rec.diskHash = read.hash;
    rec.revision = view.revision;
    rec.epoch = view.epoch;
    rec.format = format ?? rec.format ?? view.format;
    rec.origin = origin;
    rec.pending = null;
    rec.held = null;
    rec.updatedAt = this.clock.now();
    // Every caller has just seen the disk hold exactly the document's text at this path (or had a save from it accepted).
    this.witness(rec);
    await this.store.save();
    await this.dropCopy(kept);
    if (previous !== rec.textHash) await this.store.pruneBaselines(previous);
    this.lastSeen.set(rec.path, { size: read.size, mtimeMs: read.mtimeMs });
    this.setLive(rec.path, 'in-sync');
  }

  /**
   * The format guard (a formatter in the folder and another in the project rewriting each other's output): true when this
   * same rewrite, from the same content to the same content, was seen before inside the window and was then undone from
   * the other side. One round is let through; the second is stopped. A person saving, undoing and saving again in the
   * folder has no projection in between and is never stopped.
   */
  private cycled(p: string, kind: 'e' | 'p', from: string | null, to: string): boolean {
    const now = this.clock.now();
    const list = (this.cycles.get(p) ?? []).filter((e) => now - e.at <= this.timing.cycleWindowMs);
    const f = from ?? '';
    const first = list.findIndex((e) => e.kind === kind && e.from === f && e.to === to);
    const undone = first >= 0 && list.slice(first + 1).some((e) => e.kind !== kind && e.from === to && e.to === f);
    if (!undone) list.push({ kind, from: f, to, at: now });
    this.cycles.set(p, list.slice(-32));
    return undone;
  }

  private async resolvePath(p: string, listings?: Map<string, string[]>): Promise<{ abs: string; real: string; exists: boolean; link: boolean } | null> {
    const check = checkProjectPath(p);
    if (!check.ok) { this.setLive(p, 'refused', null, check.reason); return null; }
    const collision = this.collisions.find((c) => c.path === p);
    if (collision) { this.setLive(p, 'refused', collision.with, 'case-collision'); return null; }
    // The root itself first: a durable write creates missing folders, so a removed or replaced root must never be
    // recreated by a write. It pauses the bridge instead.
    const rootCheck = await this.checkRoot(false);
    if (rootCheck) { this.pauseWith(rootCheck.reason, rootCheck.detail); throw new Stopped(); }
    const r = await resolveInRoot(listings ? { ...this.ctx, listings } : this.ctx, check.segments);
    if (!r.ok) { this.setLive(p, 'refused', r.detail, r.reason); return null; }
    const live = this.live.get(p);
    if (live?.refusal) this.live.delete(p);
    return { abs: r.abs, real: r.real, exists: r.exists, link: r.link };
  }

  /** A stable read, at most `maxConcurrentReads` at once. An empty result is judged where it would be submitted (`emptySettled`). */
  private async read(abs: string): Promise<StableRead> {
    const limit = Math.max(1, this.opts.maxConcurrentReads ?? 4);
    while (this.reading >= limit) {
      await new Promise<void>((resolve) => this.readWaiters.push(resolve));
      if (this.stopped) throw new Stopped();
    }
    this.reading++;
    try {
      return await stableRead(this.fsp, abs, { settleMs: this.timing.settleMs, retries: this.timing.readRetries, lockRetries: this.timing.lockRetries, lockBackoffMs: this.timing.lockBackoffMs }, (ms) => this.sleep(ms), LIVE_EDIT_MAX_BYTES);
    } finally {
      this.reading--;
      this.readWaiters.shift()?.();
    }
  }

  /** Reports a read that gave no content, and asks for another look later when it may clear up. */
  private readTrouble(p: string, read: Exclude<StableRead, { kind: 'content' } | { kind: 'missing' }>): void {
    if (read.kind === 'locked') this.setLive(p, 'locked', `${read.code}: another program holds the file.`);
    else if (read.kind === 'unstable') this.setLive(p, 'unstable', read.detail);
    else { this.setLive(p, 'refused', null, 'not-a-file'); return; }
    this.schedule(p, this.timing.retryMs);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals: reconciling one file by hash

  /**
   * Looks at one mapped file and does what its content calls for: attach it the first time, finish a projection a kill
   * interrupted, notice an external save, or catch up with the document. `cheap` skips hashing when neither size nor
   * modification time changed since the last look (the rescan's bound on cost).
   */
  private async checkFile(p: string, how: { listings?: Map<string, string[]>; cheap: boolean }): Promise<void> {
    const docId = this.mapping.get(p);
    if (!docId) return;
    const resolved = await this.resolvePath(p, how.listings);
    if (!resolved) return;
    let rec = this.store.records.get(p);
    if (rec && (rec.docId !== docId || !rec.mapped)) rec = await this.claim(p, docId);
    if (how.cheap && rec?.diskHash && !rec.pending && !rec.held && ['in-sync', 'versioned-only'].includes(this.live.get(p)?.state ?? '')) {
      const seen = this.lastSeen.get(p);
      try {
        const st = await this.fsp.stat(resolved.abs);
        if (seen && st.size === seen.size && st.mtimeMs === seen.mtimeMs) {
          // Unchanged on disk; the document may still have moved while notifications were missed.
          const view = await this.docs.current(docId);
          if (view && view.state === 'live' && view.revision !== rec.revision && view.hash !== rec.textHash) await this.project(p, {});
          return;
        }
      } catch { /* looked at fully below */ }
    }
    if (!rec || (rec.diskHash === null && !rec.held && !rec.pending)) { await this.attach(p, resolved.abs); return; }
    const read = await this.read(resolved.abs);
    if (read.kind === 'missing') {
      if (rec.held) return;
      if (rec.pending) { rec.pending = null; await this.store.save(); }
      // Never written here (a crash came before a fresh file was installed): it is attached, which writes it again.
      if (rec.diskHash === null) { await this.attach(p, resolved.abs); return; }
      await this.hold(rec, 'missing-on-disk', 'The file was removed from the folder. The shared document is unchanged.', null);
      return;
    }
    if (read.kind !== 'content') { this.readTrouble(p, read); return; }
    this.lastSeen.set(p, { size: read.size, mtimeMs: read.mtimeMs });
    if (read.size !== 0) this.clearEmpty(p);
    if (rec.pending) {
      if (read.hash === rec.pending.diskHash) {
        // The projection was installed but not recorded (a kill between the two): adopt it, no edit is repeated. The disk
        // holds exactly the bytes the intent was to write, the document's own, so the bridge has now seen them here.
        const pending = rec.pending;
        const previous = rec.textHash;
        Object.assign(rec, { diskHash: pending.diskHash, textHash: pending.textHash, revision: pending.revision, epoch: pending.epoch, format: pending.format, origin: 'project', pending: null, updatedAt: this.clock.now() });
        this.witness(rec);
        await this.store.save();
        await this.store.pruneBaselines(previous);
      } else {
        rec.pending = null;
        await this.store.save();
      }
    }
    if (rec.held) { await this.whileHeld(rec, read); return; }
    // Nothing was ever recorded on disk here: an intent for a fresh file that was never installed (the app stopped first)
    // and a file the person put at that path since. It is their unshared work: attached, kept if it differs, never sent.
    if (rec.diskHash === null) { await this.attach(p, resolved.abs); return; }
    if (read.hash === rec.diskHash) {
      const view = await this.docs.current(docId);
      if (view?.state === 'versioned-only') {
        // A record carried here by a rename is witnessed again only when the file is the project's version.
        if (!this.proven(rec) && view.contentHash === read.hash) { await this.trackArtifact(p, view, read, 'attach'); return; }
        this.setLive(p, 'versioned-only');
        return;
      }
      this.setLive(p, 'in-sync');
      // The document moved, or the record's witness is not for this path (carried by a rename): the projection looks at
      // the file again and, finding the document's bytes or writing them, witnesses them here.
      if (view && view.state === 'live' && (view.revision !== rec.revision || !this.proven(rec))) await this.project(p, {});
      return;
    }
    await this.externalSave(rec, read);
  }

  /** First sight of a mapped file in this folder (A02, A10). Nothing that exists is overwritten. */
  private async attach(p: string, abs: string): Promise<void> {
    const docId = this.mapping.get(p)!;
    const view = await this.docs.current(docId);
    const read = await this.read(abs);
    if (read.kind !== 'content' && read.kind !== 'missing') { this.readTrouble(p, read); return; }
    const differs = 'This file differs from the project\'s version. It was not overwritten, and nothing about it was shared.';
    if (!view || view.state === 'deleted') {
      if (read.kind === 'content') await this.hold(this.record(p), 'dirty-local', 'The project has no text for this file yet.', { read, why: 'dirty-local' });
      else this.setLive(p, 'awaiting-project');
      return;
    }
    if (read.kind === 'missing') {
      if (view.state === 'versioned-only') { this.setLive(p, 'awaiting-artifact'); return; }
      this.record(p);
      await this.project(p, { fresh: true });
      return;
    }
    this.lastSeen.set(p, { size: read.size, mtimeMs: read.mtimeMs });
    if (view.state === 'versioned-only') {
      // Only a file identical to the project's version is tracked; anything else is the person's own and is not
      // reported (not its hash, size or existence) until they choose to share it.
      if (view.contentHash === read.hash) { await this.trackArtifact(p, view, read, 'attach'); return; }
      await this.hold(this.record(p), 'dirty-local', differs, { read, why: 'dirty-local' });
      return;
    }
    if (read.bytes === null) { await this.hold(this.record(p), 'dirty-local', `${differs} It is larger than the 4 MiB the live editor supports, so it was neither read into memory nor copied.`, { read, why: 'dirty-local' }); return; }
    const format = view.format ?? FALLBACK_FORMAT;
    const projected = encodeFile(view.text!, format);
    if (bytesHash(projected) === read.hash) { await this.adopt(this.record(p), read, view, view.text!, format, 'attach'); return; }
    // The same text in another newline style or encoding (a Windows checkout with CRLF, say) is the same content: it
    // attaches, and later writes keep the folder's own style.
    const decoded = decodeFile(read.bytes);
    if (decoded.kind === 'text' && textHash(decoded.text) === view.hash) { await this.adopt(this.record(p), read, view, decoded.text, decoded.format, 'attach'); return; }
    await this.hold(this.record(p), 'dirty-local', differs, { read, why: 'dirty-local' });
  }

  /** Records a versioned-only file as tracked by hash at the content read; never written here. */
  private async trackArtifact(p: string, view: DocumentView, read: Content, origin: BridgeRecord['origin']): Promise<void> {
    const rec = this.record(p);
    rec.diskHash = read.hash;
    rec.revision = view.revision;
    rec.epoch = view.epoch;
    rec.origin = origin;
    rec.updatedAt = this.clock.now();
    // Called only when the file is the project's version, or after `send` let a report of it out.
    this.witness(rec);
    await this.store.save();
    this.setLive(p, 'versioned-only', origin === 'external-tool' && view.contentHash !== read.hash ? 'The local version changed; it was reported for transfer.' : null);
  }

  /**
   * A change to a file the bridge already tracks but does not live-bridge: a versioned-only document's file, or a live
   * one grown past 4 MiB. The first is reported for the artifact path (the file is already shared); the second is local
   * work, held and never replaced.
   */
  private async artifact(p: string, view: DocumentView, read: Content): Promise<void> {
    const rec = this.record(p);
    if (view.state === 'live') {
      await this.hold(rec, 'undecodable', 'This file is now larger than the 4 MiB the live editor supports. It is kept as it is.', { read, why: 'undecodable' });
      return;
    }
    if (rec.diskHash !== read.hash && view.contentHash !== read.hash) {
      if (!this.mayLeave(rec)) { await this.hold(rec, 'dirty-local', 'This file was not put here by the bridge, so it is your own work: nothing about it was shared.', { read, why: 'dirty-local' }); return; }
      await this.send(rec, read.hash, null, { kind: 'artifact', report: { docId: view.docId, path: p, hash: read.hash, size: read.size } });
    }
    await this.trackArtifact(p, view, read, view.contentHash === read.hash ? 'attach' : 'external-tool');
  }

  /** A held file changed on disk: its newest bytes become the preserved version; nothing is submitted. */
  private async whileHeld(rec: BridgeRecord, read: Content): Promise<void> {
    const held = rec.held!;
    if (!rec.mapped) return;
    // A proposal that the project took makes the document equal to the file: the file is in step again.
    const view = await this.docs.current(rec.docId);
    if (view?.state === 'live' && view.text !== null && read.bytes !== null) {
      const decoded = decodeFile(read.bytes);
      if (decoded.kind === 'text' && textHash(decoded.text) === view.hash) { await this.adopt(rec, read, view, decoded.text, decoded.format, 'external-tool'); return; }
    }
    if (view?.state === 'versioned-only' && view.contentHash === read.hash) { await this.release(rec); await this.trackArtifact(rec.path, view, read, 'attach'); return; }
    if (held.state === 'missing-on-disk') {
      // The file came back: it is an external save against the last baseline.
      await this.release(rec);
      if (read.hash === rec.diskHash) { this.setLive(rec.path, 'in-sync'); return; }
      await this.externalSave(rec, read);
      return;
    }
    if (held.preserved?.hash !== read.hash && !['deleted-in-project-kept', 'renamed-in-project-kept'].includes(held.state)) {
      await this.hold(rec, held.state, held.detail, { read, why: held.preserved?.why ?? 'dirty-local' });
    }
  }

  /** An external save (A12), reconciled with 4A's function and submitted as the local person's change. */
  private async externalSave(rec: BridgeRecord, read: Content, attempt = 0): Promise<void> {
    const p = rec.path;
    if (!this.mayLeave(rec)) {
      await this.hold(rec, 'dirty-local', 'This file was not put here by the bridge, so it is your own work: nothing about it was shared.', { read, why: 'dirty-local' });
      return;
    }
    if (!this.emptySettled(rec, read)) return;
    const view = await this.docs.current(rec.docId);
    if (!view) { await this.hold(rec, 'dirty-local', 'The project has no text for this file now.', { read, why: 'dirty-local' }); return; }
    if (view.state === 'deleted') { await this.hold(rec, 'deleted-in-project-kept', null, { read, why: 'deleted-in-project' }); return; }
    if (view.state === 'versioned-only' || read.bytes === null) { await this.artifact(p, view, read); return; }
    const baselineText = rec.textHash ? await this.store.getText(rec.textHash) : null;
    const origin: ConflictOrigin = { kind: 'tool', actor: this.opts.actor, tool: EXTERNAL_ORIGIN };
    const result = reconcileExternal({
      docId: rec.docId, epoch: view.epoch,
      baseline: baselineText !== null && rec.textHash ? { text: baselineText, hash: rec.textHash } : null,
      external: read.bytes, current: { text: view.text!, hash: view.hash! }, format: rec.format ?? view.format, origin,
    });
    switch (result.status) {
      case 'unchanged': {
        if (result.why === 'matches-current') { const d = decodeFile(read.bytes); await this.adopt(rec, read, view, view.text!, d.kind === 'text' ? d.format : null, 'external-tool'); return; }
        // The same text as the baseline in the same format: only the bytes' record moves; then catch up if the document moved.
        // The record was a witnessed one (checked above) and the text is the one the bridge projected here.
        rec.diskHash = read.hash;
        this.witness(rec);
        await this.store.save();
        this.setLive(p, 'in-sync');
        if (view.revision !== rec.revision) await this.project(p, {});
        return;
      }
      case 'applied':
      case 'merged': {
        if (this.cycled(p, 'e', rec.diskHash, read.hash)) {
          await this.hold(rec, 'cycle-guarded', 'The same rewrite kept coming back from the folder; it was not submitted again.', { read, why: 'replaced' });
          return;
        }
        const sub = await this.send(rec, read.hash, null, { kind: 'external-change', change: { docId: rec.docId, path: p, actor: this.opts.actor, origin: EXTERNAL_ORIGIN, edits: result.edits, expectHash: result.expectHash, text: result.text, hash: result.hash, format: result.format, kind: result.status } });
        if (sub.status === 'moved') {
          if (attempt < 3) { await this.externalSave(rec, read, attempt + 1); return; }
          this.setLive(p, 'unstable', 'The shared document kept moving; the save will be reconciled again.');
          this.schedule(p, this.timing.retryMs);
          return;
        }
        if (sub.status === 'refused') { await this.hold(rec, 'dirty-local', `The project did not take the save: ${sub.reason}`, { read, why: 'dirty-local' }); return; }
        const decoded = decodeFile(read.bytes);
        const extText = decoded.kind === 'text' ? decoded.text : result.text;
        const format = result.format ?? rec.format ?? view.format;
        // The disk holds the save; for a merge the document holds more, which is projected next from this baseline.
        await this.adopt(rec, read, { ...view, revision: sub.revision }, extText, format, 'external-tool');
        if (sub.hash !== textHash(extText)) await this.project(p, {});
        return;
      }
      case 'conflict': {
        const r = await this.send(rec, read.hash, null, { kind: 'proposal', input: { path: p, actor: this.opts.actor, proposal: result.proposal } });
        await this.hold(rec, 'conflict', r.status === 'refused' ? `The proposal was not recorded: ${r.reason ?? 'refused'}. Your save is kept here.` : null, { read, why: 'conflict' }, result.proposal.id);
        return;
      }
      case 'missing-baseline':
        // The last shared text is not kept here, so the save cannot be told apart from the shared version: sending it
        // would send the whole file. It is kept, and the person may propose it (keep-mine) or take the project's.
        await this.hold(rec, 'missing-baseline', 'The last shared version of this file is not kept here, so your save could not be merged. Nothing was sent: propose it, or take the project\'s version.', { read, why: 'missing-baseline' });
        return;
      case 'baseline-mismatch':
        await this.hold(rec, 'baseline-mismatch', result.which === 'current' ? 'The shared text did not match its own hash.' : 'The kept baseline did not match its hash.', { read, why: 'baseline-mismatch' });
        return;
      case 'undecodable':
        await this.hold(rec, 'undecodable', result.detail, { read, why: 'undecodable' });
        return;
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals: projecting the document to disk

  /**
   * Writes the document's current text to the file (BRIEF 7.2 step 6). An unreconciled external save on disk is
   * reconciled first, never overwritten; an identical projection is not written again; the intent is recorded before
   * the write, so the watcher's notification for it is recognised by hash.
   */
  private async project(p: string, how: { fresh?: boolean; restore?: boolean }): Promise<void> {
    const docId = this.mapping.get(p);
    if (!docId) return;
    const rec = await this.claim(p, docId);
    const view = await this.docs.current(rec.docId);
    if (!view || view.state === 'deleted') return;
    if (view.state === 'versioned-only' || view.text === null) { if (!rec.diskHash) this.setLive(p, 'awaiting-artifact'); return; }
    const resolved = await this.resolvePath(p);
    if (!resolved) return;
    const read = await this.read(resolved.abs);
    if (read.kind !== 'content' && read.kind !== 'missing') { this.readTrouble(p, read); return; }
    if (rec.held && !how.restore) {
      if (read.kind === 'content') await this.whileHeld(rec, read);
      return;
    }
    const format = rec.format ?? view.format ?? FALLBACK_FORMAT;
    const bytes = encodeFile(view.text, format);
    const hash = bytesHash(bytes);
    if (read.kind === 'content') {
      this.lastSeen.set(p, { size: read.size, mtimeMs: read.mtimeMs });
      if (read.size !== 0) this.clearEmpty(p);
      if (read.hash === hash) { await this.adopt(rec, read, view, view.text, format, rec.origin ?? 'project'); return; }
      // Content the bridge has never recorded is never overwritten: it is attached (and kept if it differs).
      if (rec.diskHash === null) { await this.attach(p, resolved.abs); return; }
      if (read.hash !== rec.diskHash && read.hash !== rec.pending?.diskHash) { await this.externalSave(rec, read); return; }
    } else if (rec.diskHash !== null && !how.restore && !how.fresh) {
      await this.hold(rec, 'missing-on-disk', 'The file was removed from the folder. The shared document is unchanged.', null);
      return;
    }
    if (this.cycled(p, 'p', rec.diskHash, hash)) {
      await this.hold(rec, 'cycle-guarded', 'The project kept sending back a rewrite this folder had changed; it was not written again.', read.kind === 'content' ? { read, why: 'replaced' } : null);
      return;
    }
    // Walk the path again right before the write (the narrowed race in paths.ts), and look at the file once more: a save
    // that landed since the read above is reconciled, never replaced.
    const again = await this.resolvePath(p);
    if (!again) return;
    if (await this.changedSince(again.abs, read)) { this.schedule(p, 0); return; }
    // A read-only file (item 10) is not written and not retried: one look at its attribute, then the state says so. The
    // next projection, rescan or notification looks again, so clearing the attribute lets the write through.
    if (read.kind === 'content' && (await this.readOnly(again.abs))) { this.setLive(p, 'read-only', 'This file is read-only on this PC, so the project\'s changes were not written. Make it writable to receive them.'); return; }
    // Folders above the file are created one level at a time and never through a link (paths.ts, ensureFolders).
    const folders = await ensureFolders(this.ctx, path.dirname(again.abs));
    if (folders && !folders.ok) { this.setLive(p, 'refused', folders.detail, folders.reason); return; }
    const plan = await this.planWrite(again.abs, hash);
    if ('refused' in plan) {
      if (plan.busy) this.setLive(p, 'write-failed', plan.refused);
      else this.setLive(p, 'refused', plan.refused, 'escapes-root');
      return;
    }
    let out: Written | undefined;
    try {
      // The intent first, saved with the temporary file's name: a kill after the file is installed is recognised at the
      // next start by this hash, and a temporary file a kill left behind is recognised and cleared.
      const textKey = await this.store.putText(view.text);
      rec.pending = { diskHash: hash, textHash: textKey, revision: view.revision, epoch: view.epoch, format, at: this.clock.now() };
      await this.store.save();
      out = await this.commitWrite(plan, bytes, { replace: true, expect: read });
    } finally {
      // Whatever happened (a full disk refusing the baseline or the record, say), the entry goes from memory: one is not
      // left behind per peer edit (item 6). A stop leaves the durable copy for the next start to put right.
      this.store.ops.delete(plan.id);
      // Nothing was written when the baseline or the record could not be saved: the intent is not left standing in memory.
      if (out === undefined) rec.pending = null;
    }
    if (out.kind === 'written') {
      let st = { size: bytes.byteLength, mtimeMs: 0 };
      try { const s = await this.fsp.stat(plan.final); st = { size: s.size, mtimeMs: s.mtimeMs }; } catch (error) { passStop(error); /* the rescan looks again */ }
      await this.adopt(rec, { hash, ...st }, view, view.text, format, 'project');
      return;
    }
    rec.pending = null;
    await this.store.save().catch(passStop);
    if (out.kind === 'changed') { this.schedule(p, 0); return; }
    if (out.kind === 'escaped') {
      const what = !out.landed ? 'Nothing was installed.' : out.removed ? 'The file the write had made there was removed again.' : 'The file found there is not the one the write made, so it was left alone.';
      this.setLive(p, 'refused', `A folder in this path was replaced by a link while the file was written. ${what}`, 'escapes-root');
      return;
    }
    if (out.kind === 'failed' && out.readOnly) { this.setLive(p, 'read-only', 'This file is read-only on this PC, so the project\'s changes were not written. Make it writable to receive them.'); return; }
    this.setLive(p, 'write-failed', out.kind === 'failed' ? `${out.code}: ${out.detail}` : 'EEXIST: the name was taken.');
  }

  /** Whether the file has no write permission (on Windows, the read-only attribute). Unknown counts as writable. */
  private async readOnly(abs: string): Promise<boolean> {
    try {
      const st = await this.fsp.stat(abs);
      return typeof st.mode === 'number' && (st.mode & 0o222) === 0;
    } catch (error) { passStop(error); return false; }
  }

  /** Whether the file differs from a read taken moments ago, by size, modification time and identity (cheap: one stat). */
  private async changedSince(abs: string, read: StableRead): Promise<boolean> {
    try {
      const st = await this.fsp.stat(abs);
      return read.kind !== 'content' || st.size !== read.size || st.mtimeMs !== read.mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return read.kind === 'content';
      return true;
    }
  }

  /**
   * Prepares a write that cannot land outside the root: the folder's real path is taken and checked to be inside the
   * root (and not the bridge's own data), and the temporary file and the final rename are both made in that real folder,
   * never through a link. The temporary name is registered as an intent ('w'); the caller saves it before the write.
   */
  private async planWrite(abs: string, hash: string | null): Promise<WritePlan | { refused: string; busy?: boolean }> {
    if (this.store.ops.size >= MAX_OPS) return { refused: 'Too many file operations are in progress; this one will be tried again.', busy: true };
    let dirReal: string;
    try { dirReal = await this.fsp.realpath(path.dirname(abs)); } catch (error) { passStop(error); return { refused: 'The folder for this file is not there.' }; }
    if (!isInside(this.ctx.rootReal, dirReal) || this.ctx.excluded.some((d) => isInside(d, dirReal))) return { refused: 'A folder in this path leads out of the checkout folder.' };
    const final = path.join(dirReal, path.basename(abs));
    const tmp = tempNameFor(final, 'w');
    this.store.ops.set(tmp, { id: tmp, kind: 'w', at: this.clock.now(), steps: [{ from: tmp, to: final, hash }] });
    return { id: tmp, dirReal, final, tmp };
  }

  /**
   * Carries out a planned write. The temporary file is written whole (the repository's durable write) under a new random
   * name in the checked folder, and its real path is looked at: if a folder was swapped for a link since the plan, it
   * landed elsewhere, and being this write's own random name it is removed, with nothing else touched. Right before the
   * rename the folder's real path is checked again and, for a projection, the file is checked to be as read (`expect`),
   * so a save that landed while the temporary file was flushed is reconciled, never replaced. The rename is the last
   * step: it replaces the file (`replace`) or must find the name free. Should the rename still land outside (a swap in
   * the instant after the last check), the file there is removed only if it is the very file this write created (the
   * same file id as the temporary file); any other file is left alone and reported. Each failure removes the temporary
   * file, recognised by its file id.
   */
  private async commitWrite(plan: WritePlan, bytes: Uint8Array, how: { replace: boolean; expect?: StableRead }): Promise<Written> {
    const { tmp, final, dirReal } = plan;
    const failed = (error: unknown): Written => ({ kind: 'failed', code: errCode(error), detail: (error as Error | null)?.message ?? String(error) });
    if (await this.exists(tmp)) return { kind: 'failed', code: 'EEXIST', detail: 'the temporary name was taken' };
    try { await this.fsp.writeDurable(tmp, bytes, { tempName: tempNameFor }); } catch (error) { passStop(error); return failed(error); }
    let made: FileIdentity;
    try {
      if ((await this.fsp.realpath(tmp)) !== tmp) {
        await this.fsp.remove(tmp).catch(passStop);
        return { kind: 'escaped', landed: true, removed: true };
      }
      made = await this.identity(tmp);
    } catch (error) { passStop(error); await this.fsp.remove(tmp).catch(passStop); return failed(error); }
    try {
      if ((await this.fsp.realpath(dirReal)) !== dirReal) {
        // The folder was swapped after the temporary file was made: the file is not installed. The temporary file went
        // with the folder that was moved away; whatever now answers to its name elsewhere is removed only if it is it.
        await this.removeOwn(tmp, made);
        return { kind: 'escaped', landed: false, removed: false };
      }
      if (how.expect && (await this.changedSince(final, how.expect))) { await this.removeOwn(tmp, made); return { kind: 'changed' }; }
    } catch (error) { passStop(error); await this.removeOwn(tmp, made); return failed(error); }
    if (how.replace) {
      // A lock error from a file made read-only meanwhile is not a lock: it is not retried (item 10).
      let readOnly = false;
      try {
        await this.retryLocked(() => this.fsp.rename(tmp, final), async () => (readOnly = await this.readOnly(final)));
      } catch (error) {
        passStop(error);
        await this.removeOwn(tmp, made);
        return { ...(failed(error) as Extract<Written, { kind: 'failed' }>), readOnly };
      }
    } else {
      const moved = await this.moveNoReplace(tmp, final, false);
      if (moved.result !== 'moved') {
        await this.removeOwn(tmp, made);
        return moved.result === 'exists' ? { kind: 'exists' } : { kind: 'failed', code: moved.code, detail: 'the file could not be put in place' };
      }
    }
    let real: string;
    // Gone already (the person removed it at once): the next look finds it missing.
    try { real = await this.fsp.realpath(final); } catch (error) { passStop(error); return { kind: 'written' }; }
    if (isInside(this.ctx.rootReal, real)) return { kind: 'written' };
    let removed = false;
    try {
      if (sameFile(await this.identity(real), made)) { await this.fsp.remove(real); removed = true; }
    } catch (error) { passStop(error); }
    return { kind: 'escaped', landed: true, removed };
  }

  /** The entry's identity without following a link: the port's exact one when it has it, else `lstat`'s numbers. */
  private async identity(file: string): Promise<FileIdentity> {
    if (this.fsp.identify) return this.fsp.identify(file);
    const st = await this.fsp.lstat(file);
    return { dev: String(st.dev), ino: String(st.ino), size: st.size, mtimeMs: st.mtimeMs };
  }

  /** Removes a file only while it is still the one the bridge made (same file id, and empty when `empty`). */
  private async removeOwn(file: string, made: FileIdentity, empty = false): Promise<void> {
    try {
      const now = await this.identity(file);
      if (sameFile(now, made) && (!empty || now.size === 0)) await this.fsp.remove(file);
    } catch (error) { passStop(error); }
  }

  private async exists(file: string): Promise<boolean> {
    try { await this.fsp.lstat(file); return true; } catch (error) { passStop(error); return false; }
  }

  private async hashIs(file: string, hash: string): Promise<boolean> {
    try { return (await this.fsp.hashFile(file)).hash === hash; } catch (error) { passStop(error); return false; }
  }

  private rel(abs: string): string { return path.relative(this.ctx.rootReal, abs).split(path.sep).join('/'); }

  /**
   * A delete from the project: applied only when the file still matches what was last projected. The file is first
   * moved aside under a bridge name in the same folder (one atomic rename), then hashed there: only if it is still the
   * projected content is it removed; otherwise it goes back under its own name and is kept. So a save that lands between
   * the check and the removal is never lost. A delete that names another document than the one mapped changes nothing.
   * A rename still waiting for the document is dropped, and renames waiting for its path run once it is free.
   */
  private async projectDelete(p: string, docId: DocumentId): Promise<void> {
    this.pendingRenames.delete(docId);
    const current = this.pathOf(docId);
    if (current !== null && current !== p) {
      // The project names the path it had moved the document to; here it is still where it was (that rename waited).
      void this.enqueueMany([current, STRUCTURE], () => this.projectDelete(current, docId));
      return;
    }
    const rec = this.store.records.get(p);
    if (this.mapping.get(p) !== docId && rec?.docId !== docId) return;
    if (this.mapping.get(p) === docId) { this.mapping.delete(p); this.indexMapping(); }
    try { await this.deleteFile(p, rec); } finally { this.wakeWaiting(p); }
  }

  private async deleteFile(p: string, rec: BridgeRecord | undefined): Promise<void> {
    if (!rec) return;
    rec.mapped = false;
    const resolved = await this.resolvePath(p);
    if (!resolved) return;
    const read = await this.read(resolved.abs);
    if (read.kind === 'missing') { await this.forget(rec); return; }
    if (read.kind !== 'content') { this.readTrouble(p, read); return; }
    const kept = 'The project deleted this file; your local changes are still in the folder.';
    if (read.hash !== rec.diskHash || rec.held) { await this.hold(rec, 'deleted-in-project-kept', kept, { read, why: 'deleted-in-project' }); return; }
    const again = await this.resolvePath(p);
    if (!again) return;
    const removed = await this.removeIfStill(again.abs, rec.diskHash, again.link);
    if (removed.result === 'removed' || removed.result === 'gone') { await this.forget(rec); return; }
    const aside = removed.keptAs;
    const now = await this.read(again.abs);
    await this.hold(rec, 'deleted-in-project-kept', aside ? `${kept} It could not be put back under its name and is kept as ${aside}.` : kept, now.kind === 'content' ? { read: now, why: 'deleted-in-project' } : null);
  }

  /** The project deleted the document and the file is gone from the folder: the record goes, with any copy it kept. */
  private async forget(rec: BridgeRecord): Promise<void> {
    const kept = rec.held?.preserved ?? null;
    this.store.records.delete(rec.path);
    this.live.delete(rec.path);
    await this.store.save();
    await this.dropCopy(kept);
    await this.store.pruneBaselines(rec.textHash);
    this.emit();
  }

  /** A path the mapping no longer holds: renames waiting for it run now, queued behind the job that freed it. */
  private wakeWaiting(freed: string): void {
    const ci = this.ctx.caseInsensitive;
    const key = pathKey(freed, ci);
    if (this.byKey.has(key)) return;
    for (const [docId, w] of [...this.pendingRenames]) {
      if (pathKey(w.to, ci) !== key) continue;
      this.pendingRenames.delete(docId);
      void this.enqueueMany([w.from, w.to, STRUCTURE], () => this.projectRename(w.from, w.to, docId));
    }
  }

  /**
   * A rename from the project. Renames and deletes run one at a time in the order they came (they all hold the
   * STRUCTURE queue key), so each sees the mapping the earlier ones left. The file moves only when it still matches what
   * was last projected, and only onto a name that is free or already holds the same content; a target that will not
   * read, or that holds anything else, is held, never replaced, and the move itself cannot replace a file
   * (`moveNoReplace`). A target that is still another document's waits for that document to move; renames waiting on
   * each other round a ring of any length are one permutation (`permute`). A rename that only changes the letter case or
   * Unicode form of the file's name goes through a temporary name (`renameSameName`). At all times each document maps to
   * exactly one path.
   */
  private async projectRename(from: string, to: string, docId: DocumentId): Promise<void> {
    // A newer rename of a document whose earlier one is still waiting replaces it, starting from where the file is.
    this.pendingRenames.delete(docId);
    const current = this.pathOf(docId);
    if (current !== null && current !== from) {
      if (current !== to) void this.enqueueMany([current, to, STRUCTURE], () => this.projectRename(current, to, docId));
      else this.live.delete(current);
      return;
    }
    const toCheck = checkProjectPath(to);
    if (!toCheck.ok) {
      if (current !== null) {
        this.mapping.delete(from);
        const rec = this.store.records.get(from);
        if (rec) { rec.mapped = false; await this.store.save(); }
      }
      this.mapping.set(to, docId);
      this.indexMapping();
      this.setLive(to, 'refused', null, toCheck.reason);
      if (current !== null) this.wakeWaiting(from);
      return;
    }
    const ci = this.ctx.caseInsensitive;
    if (current !== null && pathKey(from, ci) === pathKey(to, ci)) { await this.renameSameName(from, to, docId); return; }
    const occPath = this.byKey.get(pathKey(to, ci));
    const occupant = occPath === undefined ? undefined : this.mapping.get(occPath);
    if (occupant !== undefined && occupant !== docId) {
      this.pendingRenames.set(docId, { from, to });
      const cycle = this.findCycle(docId);
      if (cycle) {
        for (const c of cycle) this.pendingRenames.delete(c.docId);
        void this.enqueueMany([...cycle.flatMap((c) => [c.from, c.to]), STRUCTURE], () => this.permute(cycle));
        return;
      }
      if (current !== null) this.setLive(from, 'awaiting-project', `The project moved this file to ${to}, which is still another shared file; waiting for that one to move.`);
      return;
    }
    if (current === null) {
      // A document this folder did not have: written at its new path like any new one.
      this.mapping.set(to, docId);
      this.indexMapping();
      await this.claim(to, docId);
      await this.project(to, { fresh: true });
      return;
    }
    const rec = this.store.records.get(from);
    this.mapping.delete(from);
    this.mapping.set(to, docId);
    this.indexMapping();
    try { await this.moveOne(from, to, docId, rec?.docId === docId ? rec : undefined); } finally { this.wakeWaiting(from); }
  }

  /** The waiting renames that, starting from `start`'s, lead back to it: each one's target is the next one's document. */
  private findCycle(start: DocumentId): RenameEntry[] | null {
    const ci = this.ctx.caseInsensitive;
    const chain: RenameEntry[] = [];
    const seen = new Set<DocumentId>();
    let doc = start;
    for (;;) {
      const w = this.pendingRenames.get(doc);
      if (!w || seen.has(doc)) return null;
      seen.add(doc);
      chain.push({ docId: doc, from: w.from, to: w.to });
      const occPath = this.byKey.get(pathKey(w.to, ci));
      const next = occPath === undefined ? undefined : this.mapping.get(occPath);
      if (next === undefined) return null;
      if (next === start) return chain;
      doc = next;
    }
  }

  /** One rename onto a name no other document holds. */
  private async moveOne(from: string, to: string, docId: DocumentId, rec: BridgeRecord | undefined): Promise<void> {
    const target = await this.claim(to, docId);
    if (!rec) { await this.project(to, { fresh: true }); return; }
    rec.mapped = false;
    const src = await this.resolvePath(from);
    const read = src ? await this.read(src.abs) : null;
    const dst = await this.resolvePath(to);
    if (!dst) return;
    /**
     * The record follows the document to `to` in ONE durable write (item 1). Its hashes go with it only when the file at
     * `to` now holds exactly the bytes the record names (`carry`), and even then its witness still names the old path, so
     * nothing leaves from `to` until a projection there sees the document's bytes again. When the file did not move (its
     * old name was empty) the record at `to` starts blank in that same write: a last-projected hash is never carried onto
     * a path where the bridge did not put that content, and a stop right after it leaves nothing for a restart to send.
     */
    const moveRecord = async (carry: boolean) => {
      const replaced = target.held?.preserved ?? null;
      if (carry) Object.assign(target, { diskHash: rec.diskHash, textHash: rec.textHash, revision: rec.revision, epoch: rec.epoch, format: rec.format, origin: rec.origin, projected: rec.projected ?? null });
      else Object.assign(target, { diskHash: null, textHash: null, revision: null, epoch: null, format: rec.format, origin: null, projected: null });
      Object.assign(target, { held: null, pending: null, mapped: true, updatedAt: this.clock.now() });
      this.store.records.delete(from);
      this.live.delete(from);
      this.lastSeen.delete(from);
      await this.store.save();
      // A hold the target had ends with the same content as the file moved onto it, which is on disk; a hold the old
      // record had, with its file gone from the folder, ends the way the person's own removal does.
      await this.dropCopy(replaced);
      if (!carry) { await this.dropCopy(rec.held?.preserved); await this.store.pruneBaselines(rec.textHash); }
    };
    if (!read || read.kind === 'missing') { await moveRecord(false); await this.project(to, { fresh: true }); return; }
    if (read.kind !== 'content') { this.readTrouble(from, read); return; }
    if (read.hash !== rec.diskHash || rec.held) {
      await this.hold(rec, 'renamed-in-project-kept', `The project renamed this file to ${to}; your local changes stay under the old name.`, { read, why: 'renamed-in-project' });
      target.diskHash = null;
      target.projected = null;
      await this.project(to, { fresh: true });
      return;
    }
    const taken = (there: StableRead) => this.hold(target, 'rename-target-exists', `${to} already holds another file (or one that could not be read); it was not overwritten, and ${from} was left in place.`, there.kind === 'content' ? { read: there, why: 'replaced' } : null);
    if (dst.exists) {
      const there = await this.read(dst.abs);
      if (there.kind !== 'content' || there.hash !== read.hash) { await taken(there); return; }
      // The same content is already there: the old name is removed instead of moved.
      const srcAgain = await this.resolvePath(from);
      if (srcAgain && (await this.removeIfStill(srcAgain.abs, read.hash, srcAgain.link)).result !== 'changed') { await moveRecord(true); await this.project(to, {}); return; }
      await taken(there);
      return;
    }
    const srcAgain = await this.resolvePath(from);
    const dstAgain = await this.resolvePath(to);
    if (!srcAgain || !dstAgain) return;
    const folders = await ensureFolders(this.ctx, path.dirname(dstAgain.abs));
    if (folders && !folders.ok) { this.setLive(to, 'refused', folders.detail, folders.reason); return; }
    // Through the recorded steps (item 3): the move is an intent in the record before its hard link, so a stop or a
    // crash between the link and removing the old name is completed at the next start, never left as two names.
    const moved = await this.runSteps([{ from: srcAgain.abs, to: dstAgain.abs, hash: read.hash, link: srcAgain.link }], { docId, from, to });
    if (!moved.ok && moved.exists) { await taken(await this.read(dstAgain.abs)); return; }
    if (!moved.ok) {
      // The file stays under its old name, kept and listed; the document's text is written at its new one.
      await this.hold(rec, 'renamed-in-project-kept', `The project renamed this file to ${to}, but it could not be moved (${moved.detail}) It stays under the old name.`, null);
      await this.project(to, { fresh: true });
      return;
    }
    await moveRecord(true);
    await this.project(to, {});
  }

  /**
   * A rename that changes only the letter case or Unicode form of the file's name, on a folder that treats both spellings
   * as one name: the file goes to a temporary name and then to the new spelling, under one intent. Its content does not
   * change, so local changes move with it (a held file stays held under its new spelling). A change of case in a folder
   * of the path is not carried out (4B.md): the record follows the document, and the new path is refused as before.
   */
  private async renameSameName(from: string, to: string, docId: DocumentId): Promise<void> {
    const rec = this.store.records.get(from);
    const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
    const src = dirOf(from) === dirOf(to) ? await this.resolvePath(from) : null;
    const follow = async () => {
      this.mapping.delete(from);
      this.mapping.set(to, docId);
      this.indexMapping();
      if (rec) { this.store.records.delete(from); this.store.records.set(to, { ...rec, path: to, updatedAt: this.clock.now() }); }
      this.live.delete(from);
      this.lastSeen.delete(from);
      await this.store.save();
    };
    if (!src || !src.exists || !rec) { await follow(); await this.project(to, { fresh: true }); return; }
    const read = await this.read(src.abs);
    const hash = read.kind === 'content' ? read.hash : null;
    const dst = path.join(path.dirname(src.abs), to.slice(to.lastIndexOf('/') + 1));
    const tmp = tempNameFor(src.abs, 'swap');
    const res = await this.runSteps([{ from: src.abs, to: tmp, hash, link: src.link }, { from: tmp, to: dst, hash, link: src.link }]);
    if (!res.ok) {
      // The document stays mapped where its file is, under the old spelling, so its changes still reach it.
      this.setLive(from, 'write-failed', `The project changed the letter case of this file's name to ${to}, but the file could not be renamed: ${res.detail}`);
      return;
    }
    await follow();
    await this.project(to, {});
  }

  /**
   * Renames that move documents round a ring (a to b, b to c, c to a; a swap is the ring of two): one permutation. Every
   * file must still be what was last projected; then the first goes to a temporary name inside the root, each of the
   * others moves onto the name just freed, and the temporary goes last, each with a move that cannot replace a file, all
   * under one intent (`runSteps`). If any file holds local changes or will not read, nothing moves: each path now belongs
   * to the document moving onto it, and what is on disk there is kept as local work (`keepInPlace`). A step that fails is
   * undone and the true state reported.
   */
  private async permute(cycle: RenameEntry[]): Promise<void> {
    if (cycle.some((c) => this.mapping.get(c.from) !== c.docId)) {
      // A job queued before this one moved one of them: each rename is looked at again on its own.
      for (const c of cycle) void this.enqueueMany([c.from, c.to, STRUCTURE], () => this.projectRename(c.from, c.to, c.docId));
      return;
    }
    const n = cycle.length;
    const recs = cycle.map((c) => this.store.records.get(c.from));
    const srcs: (Awaited<ReturnType<DiskBridge['resolvePath']>>)[] = [];
    for (const c of cycle) srcs.push(await this.resolvePath(c.from));
    const reads: (StableRead | null)[] = [];
    for (const s of srcs) reads.push(s ? await this.read(s.abs) : null);
    // The mapping follows the project now: each path belongs to the document moving onto it.
    for (const c of cycle) this.mapping.delete(c.from);
    for (const c of cycle) this.mapping.set(c.to, c.docId);
    this.indexMapping();
    const clean = cycle.every((c, i) => {
      const rec = recs[i], read = reads[i];
      return !!srcs[i] && !!rec && rec.docId === c.docId && !rec.held && read?.kind === 'content' && read.hash === rec.diskHash;
    });
    if (!clean) { await this.keepInPlace(cycle, reads, 'The project moved this file round with others, but one of them had local changes or would not read; nothing was moved or overwritten.'); return; }
    const s = srcs.map((x) => x!);
    const r = reads as Content[];
    const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
    // Each document's new place is in the folder of the file it replaces, under the name the project gave.
    const dsts = cycle.map((c, i) => path.join(path.dirname(s[(i + 1) % n]!.abs), base(c.to)));
    const tmp = tempNameFor(s[0]!.abs, 'swap');
    const steps: MoveStep[] = [{ from: s[0]!.abs, to: tmp, hash: r[0]!.hash, link: s[0]!.link }];
    for (let i = n - 1; i >= 1; i--) steps.push({ from: s[i]!.abs, to: dsts[i]!, hash: r[i]!.hash, link: s[i]!.link });
    steps.push({ from: tmp, to: dsts[0]!, hash: r[0]!.hash, link: s[0]!.link });
    const res = await this.runSteps(steps);
    if (!res.ok) {
      await this.keepInPlace(cycle, res.clean ? reads : null, `The project moved this file round with others, but a move failed (${res.detail}) Nothing was overwritten.`);
      return;
    }
    // The records follow their documents.
    for (const c of cycle) { this.store.records.delete(c.from); this.live.delete(c.from); this.lastSeen.delete(c.from); }
    cycle.forEach((c, i) => this.store.records.set(c.to, { ...recs[i]!, path: c.to, docId: c.docId, pending: null, held: null, mapped: true, updatedAt: this.clock.now() }));
    await this.store.save();
    for (const c of cycle) await this.project(c.to, {});
  }

  /**
   * After a permutation that did not move (or was undone): each path belongs to the document moving onto it, with a blank
   * record, and the file on disk there (what was at that path: `reads`, or read again when files may have moved) is kept
   * as local work, never written over. The old records' copies are dropped first: their files are on disk and are held
   * again here, so a full side store cannot be filled by the exchange itself.
   */
  private async keepInPlace(cycle: RenameEntry[], reads: (StableRead | null)[] | null, detail: string): Promise<void> {
    const n = cycle.length;
    const old = cycle.map((c) => this.store.records.get(c.from));
    for (const c of cycle) { this.store.records.delete(c.from); this.live.delete(c.from); this.lastSeen.delete(c.from); }
    const recs = cycle.map((c) => { const rec = this.blank(c.to, c.docId); this.store.records.set(c.to, rec); return rec; });
    await this.store.save();
    for (const o of old) { await this.dropCopy(o?.held?.preserved); await this.store.pruneBaselines(o?.textHash ?? null); }
    for (let i = 0; i < n; i++) {
      const c = cycle[i]!;
      let read: StableRead | null;
      if (reads) read = reads[(i + 1) % n] ?? null;
      else { const at = await this.resolvePath(c.to); read = at ? await this.read(at.abs) : null; }
      if (read?.kind === 'content') await this.hold(recs[i]!, 'rename-target-exists', detail, { read, why: 'replaced' });
      else await this.project(c.to, { fresh: true });
    }
  }

  /**
   * Moves made one after another under one durable intent ('swap'), each unable to replace a file. If one fails, those
   * already made are undone newest first, each undo checked; the intent is cleared only when every file is back, so a
   * file an undo could not move is put back at the next start, or kept and listed if its name is taken. The caller saves
   * the cleared intent with its records after a success.
   */
  private async runSteps(steps: MoveStep[], forward?: OpIntent['forward']): Promise<{ ok: true } | { ok: false; clean: boolean; exists: boolean; detail: string }> {
    if (this.store.ops.size >= MAX_OPS) return { ok: false, clean: true, exists: false, detail: 'Too many file operations are in progress; nothing was moved.' };
    // A single rename from the project ('move') is completed at the next start if cut short; anything else ('swap') is undone.
    const id = `${forward ? 'move' : 'swap'}-${randomBytes(6).toString('hex')}`;
    this.store.ops.set(id, forward ? { id, kind: 'move', at: this.clock.now(), steps, forward } : { id, kind: 'swap', at: this.clock.now(), steps });
    try { await this.store.save(); } catch (error) {
      // Not recorded, so not started: the entry does not stay behind in memory to be acted on later.
      this.store.ops.delete(id);
      throw error;
    }
    for (let k = 0; k < steps.length; k++) {
      const s = steps[k]!;
      const m = await this.moveNoReplace(s.from, s.to, s.link ?? false);
      if (m.result === 'moved') continue;
      const why = m.result === 'exists' ? 'EEXIST' : m.code;
      const stray: string[] = [];
      if (m.result === 'failed' && m.both) {
        stray.push(`the file at ${this.rel(s.from)} is also reachable as ${this.rel(s.to)}`);
        this.listTwoNames(s.from, s.to);
      }
      for (let j = k - 1; j >= 0; j--) {
        const u = steps[j]!;
        const back = await this.moveNoReplace(u.to, u.from, u.link ?? false);
        if (back.result !== 'moved') stray.push(`the file from ${this.rel(u.from)} is at ${this.rel(u.to)}`);
      }
      if (!stray.length) { this.store.ops.delete(id); await this.store.save(); }
      return { ok: false, clean: stray.length === 0, exists: m.result === 'exists' && k === 0, detail: stray.length ? `${why}; not every step could be undone: ${stray.join('; ')}.` : `${why}; every file is back where it was.` };
    }
    this.store.ops.delete(id);
    return { ok: true };
  }

  /** Two names left for one file whose identity cannot be told apart: both are kept and listed for the person. */
  private listTwoNames(a: string, b: string): void {
    if (isInside(this.ctx.rootReal, a)) this.twoNames.add(this.rel(a));
    if (isInside(this.ctx.rootReal, b)) this.twoNames.add(this.rel(b));
  }

  /**
   * Moves a file to a name that must be free, and never replaces anything. On Windows a plain rename replaces an existing
   * target, so the move is a hard link to the new name (which fails with EEXIST if anything is there) and then removing
   * the old name: if a file appears at the target at any moment before the link, the link fails and nothing is touched.
   * If the old name will not go, the new name is taken back (only while it is still the same file), so the file is not
   * left under two names, and the move is reported as not made; `both` says the undo failed too. Where hard links are
   * not available (another volume, a file system without them, or a symbolic link being moved) the fallback creates the
   * target exclusively as an empty placeholder (failing if anything is there), and replaces only that placeholder: just
   * before the rename it checks the placeholder is still the same empty file. Anything written into the placeholder in
   * the moment between that check and the rename is the one window left, and it is microseconds wide.
   */
  private async moveNoReplace(from: string, to: string, fromIsLink: boolean): Promise<Moved> {
    const failed = (error: unknown, both = false): Moved => ({ result: 'failed', code: errCode(error), both });
    if (!fromIsLink) {
      let linked = false;
      try { await this.fsp.link(from, to); linked = true; } catch (error) {
        passStop(error);
        if (errCode(error) === 'EEXIST') return { result: 'exists' };
        if (!['EXDEV', 'EPERM', 'ENOTSUP', 'ENOSYS', 'EINVAL', 'EACCES'].includes(errCode(error))) return failed(error);
      }
      if (linked) {
        try { await this.retryLocked(() => this.fsp.remove(from)); return { result: 'moved' }; } catch (error) {
          passStop(error);
          return failed(error, !(await this.unlinkOwn(to, from)));
        }
      }
    }
    try { await this.fsp.createExclusive(to); } catch (error) { passStop(error); return errCode(error) === 'EEXIST' ? { result: 'exists' } : failed(error); }
    let placeholder: FileIdentity;
    try { placeholder = await this.identity(to); } catch (error) { passStop(error); return failed(error); }
    try {
      await this.retryLocked(async () => {
        const now = await this.identity(to);
        const st = await this.fsp.lstat(to);
        if (!sameFile(now, placeholder) || now.size !== 0 || st.isSymbolicLink()) throw Object.assign(new Error('the placeholder changed'), { code: 'EEXIST' });
        await this.fsp.rename(from, to);
      });
      return { result: 'moved' };
    } catch (error) {
      passStop(error);
      if (errCode(error) === 'EEXIST') return { result: 'exists' };
      // Our own empty placeholder is removed again when the move failed for another reason.
      await this.removeOwn(to, placeholder, true);
      return failed(error);
    }
  }

  /** Takes back a hard link the bridge just made, only while it is still the same file as the original name. True when it is gone. */
  private async unlinkOwn(link: string, original: string): Promise<boolean> {
    try {
      if (!sameFile(await this.identity(link), await this.identity(original))) return false;
      await this.retryLocked(() => this.fsp.remove(link));
    } catch (error) { passStop(error); return false; }
    return !(await this.exists(link));
  }

  /**
   * Lock errors are retried with backoff on the bridge's timers; every attempt first checks that the bridge has not
   * stopped. `giveUp`, asked after a lock error, ends the retries at once when the error will not clear by waiting.
   */
  private async retryLocked(fn: () => Promise<void>, giveUp?: () => Promise<boolean>): Promise<void> {
    for (let i = 0; ; i++) {
      if (this.stopped) throw new Stopped();
      try { await fn(); return; } catch (error) {
        if (error instanceof Stopped || i >= this.timing.lockRetries || !['EBUSY', 'EPERM', 'EACCES'].includes(errCode(error))) throw error;
        if (giveUp && (await giveUp())) throw error;
        await this.sleep(this.timing.lockBackoffMs * 2 ** i);
      }
    }
  }

  /**
   * Removes a file only if it still holds the expected content: it is first moved aside under a bridge name in its own
   * folder (an atomic rename to a name nobody else uses), then hashed; if it is not the expected content it is moved back
   * with a move that cannot replace, so nothing written meanwhile is lost. The move aside is recorded as an intent before
   * it is made, so a kill or a stop while the file is aside is put right at the next start (`recover`). A link is removed
   * as the link itself.
   */
  private async removeIfStill(abs: string, expected: string | null, isLink: boolean): Promise<{ result: 'removed' | 'changed' | 'gone'; keptAs: string | null }> {
    if (isLink) { await this.retryLocked(() => this.fsp.remove(abs)); return { result: 'removed', keptAs: null }; }
    const aside = tempNameFor(abs, 'del');
    if (this.store.ops.size >= MAX_OPS) return { result: 'changed', keptAs: null };
    this.store.ops.set(aside, { id: aside, kind: 'del', at: this.clock.now(), steps: [{ from: abs, to: aside, hash: expected }] });
    try { await this.store.save(); } catch (error) { this.store.ops.delete(aside); throw error; }
    const done = async () => { this.store.ops.delete(aside); await this.store.save(); };
    try { await this.retryLocked(() => this.fsp.rename(abs, aside)); } catch (error) {
      passStop(error);
      await done();
      if (errCode(error) === 'ENOENT') return { result: 'gone', keptAs: null };
      throw error;
    }
    let hash: string | null = null;
    try { hash = (await this.fsp.hashFile(aside)).hash; } catch (error) { passStop(error); hash = null; }
    if (hash !== null && hash === expected) { await this.retryLocked(() => this.fsp.remove(aside)); await done(); return { result: 'removed', keptAs: null }; }
    const back = await this.moveNoReplace(aside, abs, false);
    await done();
    return { result: 'changed', keptAs: back.result === 'moved' ? null : path.basename(aside) };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals: recovery at start

  /**
   * Once, before the first pass: every file operation recorded as in progress is put right before anything looks at the
   * folder. A delete's file found aside is removed if it is still the projected content (the delete completes) and put
   * back under its name otherwise; the steps of a rename ring or a case-only rename are undone newest first, each only
   * when its file is where that step put it (by hash) and the name it came from is free; a projection's temporary file is
   * removed when it holds exactly the projection (the projection itself is redone from its intent). A file that cannot be
   * put back because its name is taken stays where it is, and the walk of the folder lists it (`listExtras`). An intent
   * naming a path outside this root is never acted on.
   */
  private async recover(): Promise<void> {
    if (!this.store.ops.size) return;
    for (const op of [...this.store.ops.values()].sort((a, b) => a.at - b.at)) {
      // Every intent was checked for shape when the record was read (store.ts, `validOp`); this guard is for one that
      // was not, so a bad intent can never stop the bridge from starting (item 8).
      try {
        const inside = op.steps.every((s) => isInside(this.ctx.rootReal, s.from) && isInside(this.ctx.rootReal, s.to));
        if (inside) {
          if (op.kind === 'del') await this.recoverDelete(op);
          else if (op.kind === 'w') await this.recoverWrite(op);
          else if (op.kind === 'move') await this.recoverMove(op);
          else await this.recoverMoves(op);
        }
      } catch (error) { passStop(error); /* left as it is; the walk lists what remains */ }
      this.store.ops.delete(op.id);
    }
    await this.store.save();
  }

  /**
   * Whether two names are one file: true or false when both file ids are known, null when either is unknown (file id 0,
   * empty or absent; item 5). Two names that hold different bytes are different files whatever their ids say.
   */
  private async sameEntry(a: string, b: string, hash: string | null): Promise<boolean | null> {
    let ia: FileIdentity, ib: FileIdentity;
    try { ia = await this.identity(a); ib = await this.identity(b); } catch (error) { passStop(error); return false; }
    if (knownId(ia) && knownId(ib)) return sameFile(ia, ib);
    // Unknown ids: content that differs still proves two files; the same content proves nothing.
    if (ia.size !== ib.size) return false;
    if (hash !== null) {
      const [ha, hb] = [await this.hashIs(a, hash), await this.hashIs(b, hash)];
      if (ha !== hb) return false;
    }
    return null;
  }

  private async recoverDelete(op: OpIntent): Promise<void> {
    const s = op.steps[0];
    if (!s || !(await this.exists(s.to))) return;
    if (await this.exists(s.from)) {
      // A name is back at the file's place (a put-back cut between its link and removing the side name, or a new file).
      const same = await this.sameEntry(s.to, s.from, s.hash);
      if (same === true) await this.retryLocked(() => this.fsp.remove(s.to));
      else if (same === null) this.listTwoNames(s.from, s.to);
      // Different files: the side name keeps what the delete moved, and the walk lists it, never deleted unless projected.
      else if (s.hash !== null && (await this.hashIs(s.to, s.hash))) await this.retryLocked(() => this.fsp.remove(s.to));
      return;
    }
    if (s.hash !== null && (await this.hashIs(s.to, s.hash))) { await this.retryLocked(() => this.fsp.remove(s.to)); return; }
    await this.moveNoReplace(s.to, s.from, false);
  }

  private async recoverWrite(op: OpIntent): Promise<void> {
    const s = op.steps[0];
    if (s && s.hash !== null && (await this.exists(s.from)) && (await this.hashIs(s.from, s.hash))) await this.retryLocked(() => this.fsp.remove(s.from));
  }

  /** Steps of a ring or a case-only rename, undone newest first; each only when its file is where that step put it. */
  private async recoverMoves(op: OpIntent): Promise<void> {
    for (const s of [...op.steps].reverse()) {
      if (!(await this.exists(s.to))) continue;
      if (await this.exists(s.from)) {
        // Cut short between the hard link and removing the old name (or a call already under way when the bridge
        // stopped finished later): the new name is the bridge's own link to the same file, and it is taken back. With
        // identities that cannot be told apart, both names stay and are listed; nothing is removed on a guess.
        const same = await this.sameEntry(s.to, s.from, s.hash);
        if (same === true) await this.unlinkOwn(s.to, s.from);
        else if (same === null) this.listTwoNames(s.from, s.to);
        continue;
      }
      if (s.hash !== null && !(await this.hashIs(s.to, s.hash))) continue;
      await this.moveNoReplace(s.to, s.from, s.link ?? false);
    }
  }

  /**
   * One rename from the project cut short (item 3). The project has already moved the document, so the move is completed
   * (rolled forward): a half-made hard link loses its old name, a move not begun is made if the file is still what was
   * projected and the new name is free, and the record follows the file in the same save as the cleared intent. Its
   * witness still names the old path, so nothing leaves from the new one until a projection there. Two names whose
   * identity cannot be told apart both stay and are listed.
   */
  private async recoverMove(op: OpIntent): Promise<void> {
    const s = op.steps[0]!;
    const toThere = await this.exists(s.to);
    const fromThere = await this.exists(s.from);
    if (toThere && fromThere) {
      const same = await this.sameEntry(s.to, s.from, s.hash);
      if (same === null) { this.listTwoNames(s.from, s.to); return; }
      // Another file took the new name: nothing of this move happened there.
      if (same === false) return;
      await this.retryLocked(() => this.fsp.remove(s.from));
    } else if (fromThere) {
      if (s.hash === null || !(await this.hashIs(s.from, s.hash))) return;
      if ((await this.moveNoReplace(s.from, s.to, s.link ?? false)).result !== 'moved') return;
    } else if (!toThere) return;
    const f = op.forward;
    if (!f) return;
    const old = this.store.records.get(f.from);
    if (!old || old.docId !== f.docId || old.held || old.diskHash !== s.hash) return;
    const there = this.store.records.get(f.to);
    if (there && there.docId === f.docId && there.mapped && there.diskHash !== null) { this.store.records.delete(f.from); return; }
    this.store.records.set(f.to, { ...old, path: f.to, mapped: true, pending: null, held: null, updatedAt: this.clock.now() });
    this.store.records.delete(f.from);
  }

  /** Whether a running operation's intent names this path (its temporary file is then not a leftover). */
  private tracked(abs: string): boolean {
    for (const op of this.store.ops.values()) for (const s of op.steps) if (s.from === abs || s.to === abs) return true;
    return false;
  }

  /**
   * For `resume({ acceptRoot })`: each stored preserved version is written beside its file in the confirmed folder,
   * unless that file already holds exactly it. Returns the paths whose version could not be placed.
   */
  private async placeKeptCopies(): Promise<string[]> {
    const unsafe: string[] = [];
    for (const rec of [...this.store.records.values()]) {
      const kept = rec.held?.preserved;
      if (!kept?.stored) continue;
      const bytes = await this.store.getPreserved(kept.hash);
      if (!bytes) continue;
      const check = checkProjectPath(rec.path);
      if (!check.ok) { unsafe.push(rec.path); continue; }
      const there = await resolveInRoot(this.ctx, check.segments).catch(() => null);
      if (there?.ok && there.exists && (await this.hashIs(there.abs, kept.hash))) continue;
      const side = await this.writeBeside(rec.path, bytes, kept.hash);
      if ('error' in side) unsafe.push(rec.path);
    }
    return unsafe;
  }

  /** Writes the person's bytes under a free name beside a file ("name.mine-<hash>.ext"), never over anything. */
  private async writeBeside(p: string, bytes: Uint8Array, hash: string): Promise<{ path: string } | { error: string }> {
    const check = checkProjectPath(p);
    if (!check.ok) return { error: 'The path cannot be used in this folder.' };
    const folders = await ensureFolders(this.ctx, path.join(this.ctx.rootReal, ...check.segments.slice(0, -1)));
    if (folders && !folders.ok) return { error: folders.detail ?? folders.reason };
    const side = await this.sideFileFor(p, hash);
    if (!side) return { error: 'No free name was found beside the file for your version.' };
    const plan = await this.planWrite(side.abs, bytesHash(bytes));
    if ('refused' in plan) return { error: plan.refused };
    let out: Written;
    try {
      await this.store.save();
      out = await this.commitWrite(plan, bytes, { replace: false });
    } finally { this.store.ops.delete(plan.id); }
    await this.store.save();
    if (out.kind === 'written') return { path: side.path };
    return { error: out.kind === 'failed' ? `${out.code}: ${out.detail}.` : out.kind === 'exists' ? 'The name beside the file was taken meanwhile.' : 'A folder in the path changed while the file was written.' };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals: the person's choices

  private async applyChoice(p: string, choice: LocalChoice): Promise<void> {
    const rec = this.store.records.get(p);
    if (!rec?.held) return;
    if (choice === 'decide-later') { rec.held.later = true; await this.store.save(); this.emit(); return; }
    const resolved = await this.resolvePath(p);
    if (!resolved) return;
    const read = await this.read(resolved.abs);
    if (read.kind !== 'content' && read.kind !== 'missing') { this.readTrouble(p, read); return; }
    if (read.kind === 'content' && read.hash !== rec.held.preserved?.hash) {
      // The file changed since it was set aside: keep the newest bytes first, so the choice acts on what is there.
      await this.hold(rec, rec.held.state, rec.held.detail, { read, why: rec.held.preserved?.why ?? 'dirty-local' });
    }
    const view = await this.docs.current(rec.docId);
    if (choice === 'keep-mine-as-proposal') {
      if (read.kind !== 'content' || !view) return;
      // The person chose the version the page showed them, which is now the one on disk (refreshed just above).
      const chosen = rec.held?.preserved?.hash ?? null;
      const decoded = read.bytes === null ? null : decodeFile(read.bytes);
      if (view.state !== 'live' || view.text === null || decoded?.kind !== 'text') {
        // Not text the editor can merge (versioned-only, binary or too large): offered as a version of its own, which is
        // the first time anything about the file leaves this device, by the person's choice.
        await this.send(rec, read.hash, chosen, { kind: 'artifact', report: { docId: rec.docId, path: p, hash: read.hash, size: read.size } });
        await this.hold(rec, 'proposal-pending', 'Your version was offered to the project as a new version.', null);
        return;
      }
      const proposal = localWorkProposal({ docId: rec.docId, epoch: view.epoch, current: view.text, mine: decoded.text, origin: { kind: 'tool', actor: this.opts.actor, tool: EXTERNAL_ORIGIN } });
      const r = await this.send(rec, read.hash, chosen, { kind: 'proposal', input: { path: p, actor: this.opts.actor, proposal } });
      await this.hold(rec, 'proposal-pending', r.status === 'refused' ? `The proposal was not recorded: ${r.reason ?? 'refused'}.` : null, null, r.status === 'recorded' ? proposal.id : null);
      return;
    }
    // take-project-keep-side-file
    let moved = false;
    if (read.kind === 'content') {
      let sidePath: string;
      if (read.bytes === null || view?.state === 'versioned-only') {
        // A large or versioned-only file is moved to the side name, not copied: nothing is read into memory, and the
        // project's version then arrives at the freed name (written, or transferred by the artifact path).
        const side = await this.sideFileFor(p, read.hash);
        if (!side) { this.setLive(p, 'write-failed', 'No free name was found beside the file for your version.'); return; }
        // Through the recorded steps (item 3): cut short between the link and removing the old name, the next start
        // takes the side name back, so the person's file is never left under two names and the choice can be made again.
        const result = await this.runSteps([{ from: resolved.abs, to: side.abs, hash: read.hash, link: resolved.link }]);
        if (!result.ok) { this.setLive(p, 'write-failed', `${result.detail} Your version could not be moved beside the file, so the file was left as it is.`); return; }
        moved = true;
        sidePath = side.path;
      } else {
        // Written the way a projection is (inside the checked folder, never through a link), and never over a file.
        const side = await this.writeBeside(p, read.bytes, read.hash);
        if ('error' in side) { this.setLive(p, 'write-failed', `${side.error} Your version was not written beside the file, so the file was left as it is.`); return; }
        sidePath = side.path;
      }
      if (rec.held.preserved) rec.held.preserved.sideFile = sidePath;
      // The disk now counts as last seen, so the projection may replace it: the person's bytes are in the side file.
      rec.diskHash = moved ? null : read.hash;
    } else {
      // The file is gone from the folder: "keep mine beside it" writes the kept copy as the side file, so the hold can end
      // with the person's version safe on disk.
      const kept = rec.held.preserved;
      const bytes = kept?.stored ? await this.store.getPreserved(kept.hash) : null;
      if (kept && bytes) {
        const side = await this.writeBeside(p, bytes, kept.hash);
        if ('error' in side) { this.setLive(p, 'write-failed', `${side.error} Your kept version stays in the bridge's side store.`); return; }
        kept.sideFile = side.path;
      }
      rec.diskHash = null;
    }
    const kept = rec.held.preserved;
    rec.held = null;
    await this.store.save();
    if (kept?.stored && kept.sideFile) await this.store.dropPreserved(kept.hash);
    if (view?.state === 'versioned-only') { this.setLive(p, 'awaiting-artifact', kept?.sideFile ? `Your version is kept beside it as ${kept.sideFile}.` : null); return; }
    await this.project(p, { restore: true });
    if (kept?.sideFile) this.setLive(p, this.store.records.get(p)?.held?.state ?? this.live.get(p)?.state ?? 'in-sync', `Your version is kept beside it as ${kept.sideFile}.`);
  }

  /** A free name beside the file for the person's version: "name.mine-<hash>.ext", checked like any project path. */
  private async sideFileFor(p: string, hash: string): Promise<{ path: string; abs: string } | null> {
    const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '';
    const name = p.slice(dir.length);
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    for (let n = 0; n < 5; n++) {
      const candidate = `${dir}${stem}.mine-${hash.slice(0, 8)}${n ? `-${n}` : ''}${ext}`;
      const check = checkProjectPath(candidate);
      if (!check.ok || this.byKey.has(pathKey(candidate, this.ctx.caseInsensitive))) continue;
      const r = await resolveInRoot(this.ctx, check.segments);
      if (r.ok && !r.exists) return { path: candidate, abs: r.abs };
    }
    return null;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals: files only the folder has

  /**
   * Lists files the project does not have (A02): left alone, never read. Links are not followed; Git internals are
   * skipped. A bridge temporary that can hold a person's file (a delete's move aside, a rename's middle step) and that no
   * running operation names is a leftover from before an intent was kept for it: it is put back under its own name when
   * that name is free, and otherwise kept and listed, never deleted. A projection's leftover temporary (the project's
   * text) is listed, not put back.
   */
  private async listExtras(): Promise<void> {
    const max = this.opts.maxExtraListed ?? 500;
    const out: string[] = [];
    let visited = 0;
    let truncated = false;
    const stack: string[] = [''];
    while (stack.length) {
      const rel = stack.pop()!;
      const dir = rel ? path.join(this.ctx.rootReal, ...rel.split('/')) : this.ctx.rootReal;
      if (this.ctx.excluded.some((d) => isInside(d, dir))) continue;
      let entries;
      try { entries = await this.fsp.readdir(dir); } catch { continue; }
      for (const e of entries) {
        if (++visited > 50_000) { truncated = true; stack.length = 0; break; }
        const child = rel ? `${rel}/${e.name}` : e.name;
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) { if (e.name.toLowerCase() !== '.git') stack.push(child); continue; }
        if (!e.isFile()) continue;
        const left = LEFTOVER_RE.exec(e.name);
        if (left && !this.tracked(path.join(dir, e.name))) {
          if (left[2] !== 'w') {
            let back: Moved;
            const leftAbs = path.join(dir, e.name), originalAbs = path.join(dir, left[1]!);
            try { back = await this.moveNoReplace(leftAbs, originalAbs, false); } catch { return; }
            if (back.result === 'moved') {
              const original = rel ? `${rel}/${left[1]!}` : left[1]!;
              if (!this.byKey.has(pathKey(original, this.ctx.caseInsensitive)) && out.length < max) out.push(original);
              continue;
            }
            // The name is taken by the very same file (a put-back cut after its link): the leftover is only a second name.
            if (back.result === 'exists') {
              try { if ((await this.sameEntry(leftAbs, originalAbs, null)) === true) { await this.fsp.remove(leftAbs); continue; } } catch { return; }
            }
          }
          if (out.length >= max) { truncated = true; continue; }
          out.push(child);
          continue;
        }
        if (TEMP_RE.test(e.name)) continue;
        if (this.byKey.has(pathKey(child, this.ctx.caseInsensitive))) continue;
        if (out.length >= max) { truncated = true; continue; }
        out.push(child);
      }
    }
    // Names left for one file whose identity could not be told (item 5) are listed, mapped or not, while both are there.
    for (const rel of [...this.twoNames]) {
      if (!(await this.exists(path.join(this.ctx.rootReal, ...rel.split('/'))))) { this.twoNames.delete(rel); continue; }
      if (!out.includes(rel) && out.length < max) out.push(rel);
    }
    this.extraLocal = out.sort();
    this.extraTruncated = truncated;
  }
}

function pauseOptions(reason: BridgePauseReason): BridgePauseOption[] {
  switch (reason) {
    case 'base-mismatch': return ['resume', 'use-separate-folder'];
    case 'root-missing': return ['resume', 'choose-folder'];
    case 'root-changed': return ['resume', 'choose-folder'];
    case 'requested': return ['resume'];
  }
}
