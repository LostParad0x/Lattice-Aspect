// The heavy-job lease (upgrade plan 1.1, 2026-11-10): one answer, for the whole PC, to "may a heavy command start now?".
//
// Several agents work on this PC at once, most of them outside Agentic OS, each in its own terminal. Twice they hurt the
// machine: two full test suites at once stalled every other agent, and an uncapped probe forced a shutdown (2026-11-01).
// The app caps its own agent turns (FairSlots in server/agents/runner.ts), but nothing limited heavy commands across
// agents. This module is that limit. It is plain Node with nothing of the app in it, so any script can use it whether or
// not Agentic OS runs: scripts/job.mjs is its command line, and check-isolated.mjs, check-fast.mjs and release.mjs install
// take a lease themselves.
//
// Where: <home>/.agentic-os/leases, beside the MCP gateway's folder. Never under %LOCALAPPDATA%: the Claude desktop app is
// an MSIX package and redirects that folder for every process its sessions start, so two agents would each see a folder of
// their own (docs/CHECKPOINT.md, the gateway's events store). AOS_LEASES_DIR names another folder (tests, stand-ins).
//   held/<class>.<id>.json       one file per lease: who holds it. The file's modified time is its heartbeat.
//   waiting/<since>.<id>.json    one file per waiter, oldest first: the queue.
//   cancel/<id>                  a request that a waiter stop (job.mjs cancel).
//   log.jsonl                    what happened: granted, released, recovered (a takeover), timed-out, cancelled, lost.
//
// How taking and releasing are atomic. Every lease and every waiter is a file of its own, named with an id made for that
// one acquisition and never used again. A lease file is written whole under tmp\ (created with the exclusive flag "wx")
// and then renamed into held\, so it appears complete or not at all. Three things the file system guarantees carry the rest:
//  1. A file that exists before a directory listing starts, and is not removed during it, is in that listing.
//  2. Removing a file by name succeeds for exactly one of the processes that try; the others get ENOENT.
//  3. A name that is never reused cannot come to mean another holder's file.
// Taking (claim): put my file in held\, then list held\. If anything else there is in my way (another class that runs
// alone, or my class at its limit), remove my file and wait; otherwise the lease is mine. Two takers cannot both pass:
// the one that listed later put its file there before its listing, and the earlier one's file was already there and
// stays, so by (1) the later one saw it and backed off. With a limit of N the same holds for the last of N+1.
// Releasing and recovering are one removal of one never-reused name (2, 3), so a release can only ever remove the
// releaser's own lease, and of several processes that recover the same dead lease exactly one does and records it.
// One fixed lock file made with "wx" was not used: taking it is atomic, but taking it over from a dead holder is not
// (the remover cannot know the name still means the dead holder's file, and may remove a newer holder's).
//
// What a crash leaves, and who clears it. A holder that ends without releasing (killed, crashed) leaves its file. The
// next taker, or job.mjs release --stale, removes it at once when the holder's process is gone, and records the takeover.
// A holder whose process is still there but whose heartbeat is older than its limit (one minute) is removed only after
// the same old heartbeat has been seen twice, two heartbeats apart: after the PC sleeps, or the clock is set, every
// heartbeat looks old for a moment, and a live holder's next beat clears the doubt. The heartbeat is written by a thread
// of its own, so a holder busy in a synchronous child (spawnSync in the check scripts) still beats. A holder that finds
// its file gone has lost the lease (it stopped beating for over a minute while alive) and is told, so it can end its work.
//
// The pause's hold (upgrade plan 1.2, 2026-11-10). While its owner has paused Agentic OS ("pause everything"), the app
// keeps one more file here, hold.json: who set the pause, at which level and since when, and the PID of the service that
// holds it. While the hold is in force no lease is granted: every taker treats it as in its way, keeps its place in the
// queue and says it is held by a pause. Leases already held are not touched, and a job inside a lease its caller holds
// runs on. The hold is in force only while the service that wrote it is there and beating (it writes the file again
// every five seconds). A service that crashed or was closed leaves a hold that lapses: at once when its process is gone,
// after a minute without a beat otherwise. The next taker removes a lapsed hold and records it, so a crash never leaves
// the PC's heavy jobs held. It is the one file the app writes here (setHold, clearHold); it takes, releases and cancels
// no lease.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { Worker } from 'node:worker_threads';

/**
 * The job classes: the one table every taker reads. limit is how many may hold the class at once. alone means a holder
 * of the class runs with no other lease of any class beside it, and waits until there is none.
 */
export const JOB_CLASSES = Object.freeze({
  // A full test suite, an install, a build of what the installed app serves. Two of these at once are what stalled every
  // other agent on this PC, so there is one at a time, and nothing else that is leased runs beside it.
  exclusive: Object.freeze({ limit: 1, alone: true, about: 'A full test suite, an install or a build: one at a time on this PC, with no other leased job beside it.' }),
  // A quick check that stands by itself: the everyday check (three test workers for under three minutes), a type check, a
  // lint, one test file. Three at once is nine test workers at below-normal priority, which this PC carries; a fourth waits.
  light: Object.freeze({ limit: 3, alone: false, about: 'A quick independent check: up to three at once, held out while an exclusive job runs.' }),
});

/** A holder touches its lease this often. */
export const HEARTBEAT_MS = 5_000;
/** A lease whose process is still there but whose heartbeat is older than this is taken over (after the second look). */
export const STALE_AFTER_MS = 60_000;
/** A waiter looks again this often. */
export const POLL_MS = 1_000;
/** A waiter gives up after this long unless it is told another time. */
export const DEFAULT_WAIT_MS = 30 * 60_000;
/** A lease holder gives its id to the command it runs under this name, so a script inside it does not wait for itself. */
export const LEASE_ENV = 'AOS_JOB_LEASE';
const LOG_LIMIT = 256 * 1024;

/** code: TIMEOUT (holders, ahead), CANCELLED, NESTED, BAD_REQUEST or UNAVAILABLE. */
export class LeaseError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'LeaseError';
    this.code = code;
    Object.assign(this, detail);
  }
}

const mono = () => performance.now();
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const positive = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);
/** One line of plain text: a label or a command as it is kept and printed (no line breaks, no control characters). */
const text = (value, max) => String(value ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, max);
const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const pause = (ms, signal) => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

/** A length of time in words: 40 s, 12 min, 1.5 h. */
export const ago = (ms) => (ms < 90_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`);

/** Whether a process with this id is there. One this user may not signal (EPERM) is there. */
export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/** Ends a process this script started, and what it started, by its id. */
export function endTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 15_000, windowsHide: true, env: process.env }); return; }
  // elsewhere the id is the leader of a process group of its own (job.mjs starts its guard that way)
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* it has ended */ } }
}

/** The lease folder: AOS_LEASES_DIR when it names one, otherwise <home>/.agentic-os/leases. */
export function leasesDir(env = process.env) {
  const named = env.AOS_LEASES_DIR;
  if (!named) return path.join(os.homedir(), '.agentic-os', 'leases');
  if (!path.isAbsolute(named)) throw new LeaseError('BAD_REQUEST', 'AOS_LEASES_DIR must be an absolute path.');
  return path.resolve(named);
}

const folders = (dir) => ({ dir, held: path.join(dir, 'held'), waiting: path.join(dir, 'waiting'), cancel: path.join(dir, 'cancel'), tmp: path.join(dir, 'tmp'), log: path.join(dir, 'log.jsonl') });
const unusable = (f, error) => new LeaseError('UNAVAILABLE', `The lease folder ${f.dir} cannot be written (${error.code ?? error.message}), so nothing was started. An agent held to its own folder needs this one among the places it may write.`);
function ensure(f) {
  try { for (const d of [f.held, f.waiting, f.cancel, f.tmp]) fs.mkdirSync(d, { recursive: true }); } catch (error) { throw unusable(f, error); }
}

/** One line of the log. The log is a record and never a gate: a line that cannot be written stops nothing. */
function note(f, event) {
  try {
    try { if (fs.statSync(f.log).size > LOG_LIMIT) fs.renameSync(f.log, path.join(f.dir, 'log.1.jsonl')); } catch { /* no log yet, or another process moved it on */ }
    fs.appendFileSync(f.log, `${JSON.stringify({ at: iso(), ...event })}\n`);
  } catch { /* see above */ }
}

/** The newest lines of the log, oldest first. Reads the file's end only. */
function recent(f, count) {
  try {
    const size = fs.statSync(f.log).size, length = Math.min(size, 32 * 1024), buffer = Buffer.alloc(length), fd = fs.openSync(f.log, 'r');
    try { fs.readSync(fd, buffer, 0, length, size - length); } finally { fs.closeSync(fd); }
    const lines = buffer.toString('utf8').split('\n').filter(Boolean);
    const out = [];
    // the first line of a partial read may be cut
    for (const line of lines.slice(length < size ? 1 : 0)) { try { out.push(JSON.parse(line)); } catch { /* a cut line */ } }
    return out.slice(-count);
  } catch { return []; }
}

const HELD_NAME = /^([a-z][a-z0-9]*)\.([0-9a-f-]{36})\.json$/;
const TICKET_NAME = /^(\d{13})\.([0-9a-f-]{36})\.json$/;

function entries(folder, pattern) {
  let names;
  try { names = fs.readdirSync(folder); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const out = [];
  for (const name of names.sort()) {
    const m = pattern.exec(name);
    if (!m) continue;
    const entry = { file: path.join(folder, name), name, key: m[1], id: m[2], record: undefined, mtimeMs: undefined };
    try {
      entry.mtimeMs = fs.statSync(entry.file).mtimeMs;
      const record = JSON.parse(fs.readFileSync(entry.file, 'utf8'));
      if (record && typeof record === 'object' && record.id === entry.id) entry.record = record;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      // being removed at this moment (Windows answers EPERM), or damaged: it stays in the list, unreadable, and counts
    }
    out.push(entry);
  }
  return out;
}
/** Every lease file, each with its class (from the name), its record when it can be read, and its heartbeat. */
const heldEntries = (f) => entries(f.held, HELD_NAME).map((e) => ({ ...e, class: e.key }));
const waitingEntries = (f) => entries(f.waiting, TICKET_NAME);

/**
 * held: its process is there and its heartbeat is recent. gone: its process is not there. silent: its process is there
 * (or cannot be told) and its heartbeat is too old; it is taken over only after confirmMs more with no beat.
 */
function assess(entry, now = Date.now()) {
  const r = entry.record;
  if (!r) return { state: 'silent', reason: 'its record cannot be read', confirmMs: STALE_AFTER_MS };
  // a process id means something on the PC that wrote it only
  if ((!r.host || r.host === os.hostname()) && !pidAlive(r.pid)) return { state: 'gone', reason: `its process (PID ${r.pid}) is gone` };
  const limit = positive(r.staleAfterMs, STALE_AFTER_MS), age = now - entry.mtimeMs;
  if (age > limit) return { state: 'silent', reason: `no heartbeat for ${ago(age)} (its limit is ${ago(limit)})`, confirmMs: 2 * positive(r.heartbeatMs, HEARTBEAT_MS) };
  return { state: 'held' };
}

function holderView(entry, now = Date.now()) {
  const r = entry.record ?? {}, a = assess(entry, now);
  // a holder past the limit it gave itself still holds (its process is there and beating); it is only said
  const note = a.reason ?? (r.limitMs && r.began && now - Date.parse(r.began) > r.limitMs ? `over its own time limit of ${ago(r.limitMs)}` : undefined);
  return {
    id: entry.id, class: entry.class, pid: r.pid ?? null, label: r.label ?? '', command: r.command ?? '', cwd: r.cwd ?? '', began: r.began ?? null,
    heartbeatAt: entry.mtimeMs === undefined ? null : iso(entry.mtimeMs), state: a.state, ...(note ? { note } : {}),
    ...(r.limitMs ? { limitMs: r.limitMs } : {}), ...(r.tookOver?.length ? { tookOver: r.tookOver } : {}),
  };
}
const waiterView = (entry, position) => {
  const r = entry.record ?? {};
  return { id: entry.id, class: r.class ?? '', pid: r.pid ?? null, label: r.label ?? '', command: r.command ?? '', cwd: r.cwd ?? '', since: r.since ?? iso(Number(entry.key)), position };
};
/** A waiter is in the queue while its process is there and it has looked within the stale limit. */
const ticketLive = (entry, now) => (entry.record ? (entry.record.host && entry.record.host !== os.hostname() ? true : pidAlive(entry.record.pid)) : true) && now - (entry.mtimeMs ?? now) <= STALE_AFTER_MS;

/** A holder in one line: PID, class, label, command, folder, how long. */
export function describeHolder(h, now = Date.now()) {
  const since = h.began ?? h.since;
  return `PID ${h.pid ?? 'unknown'} (${[h.class, h.label].filter(Boolean).join(', ')})${h.command ? `: \`${h.command}\`` : ''}${h.cwd ? ` in ${h.cwd}` : ''}${since ? `, ${h.began ? 'for' : 'waiting'} ${ago(now - Date.parse(since))}` : ''}${h.note ? ` [${h.note}]` : ''}`;
}

const holdFile = (f) => path.join(f.dir, 'hold.json');

/**
 * The pause's hold, when the folder has one: who set it, and whether it is in force. lapsed: the service that wrote it is
 * gone, or has not beaten for the stale limit (a record that cannot be read counts by its beat alone).
 */
function holdOf(f, now = Date.now()) {
  const file = holdFile(f);
  let mtimeMs, r = {};
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { return undefined; }
  try { const read = JSON.parse(fs.readFileSync(file, 'utf8')); if (read && typeof read === 'object') r = read; } catch { /* being written this moment, or damaged */ }
  const pid = Number.isSafeInteger(r.pid) ? r.pid : null, age = now - mtimeMs;
  const gone = pid !== null && (!r.host || r.host === os.hostname()) && !pidAlive(pid);
  const lapsed = gone ? `the service that set it (PID ${pid}) is gone` : age > STALE_AFTER_MS ? `the service that set it has not beaten for ${ago(age)}` : undefined;
  return { file, by: text(r.by, 200), level: text(r.level, 20), since: typeof r.since === 'string' ? r.since : null, pid, heartbeatAt: iso(mtimeMs), state: lapsed ? 'lapsed' : 'in force', ...(lapsed ? { note: lapsed } : {}) };
}
const holdView = (hold) => { const view = { ...hold }; delete view.file; return view; };
/** A hold in one line, for a waiter's notice and its refusal. */
export function describeHold(h, now = Date.now()) {
  return `a pause of Lattice Aspect (${h.level || 'hold'}, set by ${h.by || 'its owner'}${h.since ? ` ${ago(now - Date.parse(h.since))} ago` : ''}${h.pid ? `, service PID ${h.pid}` : ''})`;
}

/** The hold in force now, if any. A lapsed one is removed on the way (one remover wins) and the removal recorded. */
function holdInForce(f, now, who) {
  const hold = holdOf(f, now);
  if (!hold) return undefined;
  if (hold.state === 'in force') return hold;
  try { fs.unlinkSync(hold.file); note(f, { event: 'hold-lapsed', pid: hold.pid, by: hold.by, reason: hold.note, clearedBy: who }); } catch { /* another taker removed it */ }
  return undefined;
}

/**
 * Sets (or beats) the pause's hold: written whole and given its name, so a taker sees all of it or the one before. For
 * Agentic OS only, while its owner has paused it; called again every few seconds as its heartbeat.
 */
export function setHold({ dir, by, level, since, pid = process.pid } = {}) {
  const f = folders(dir ?? leasesDir()), file = holdFile(f);
  const record = { v: 1, by: text(by, 200), level: text(level, 20), since: typeof since === 'string' ? since : iso(), pid, host: os.hostname() };
  const before = holdOf(f);
  // the same hold again is its heartbeat: only its time is set, so no taker ever reads a file being replaced
  if (before && before.pid === pid && before.by === record.by && before.level === record.level && before.since === record.since) {
    try { const now = new Date(); fs.utimesSync(file, now, now); return holdView(holdOf(f) ?? before); } catch { /* removed meanwhile: written again below */ }
  }
  const tmp = path.join(f.tmp, `hold.${pid}.${randomUUID()}.json`);
  try {
    ensure(f);
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
    throw error instanceof LeaseError ? error : new LeaseError('UNAVAILABLE', `The pause's hold could not be written in ${f.dir} (${error.code ?? error.message}), so heavy jobs on this PC are not held.`);
  }
  if (!before || before.pid !== pid || before.level !== record.level) note(f, { event: 'hold-set', pid, by: record.by, level: record.level });
  const set = holdOf(f);
  return set ? holdView(set) : undefined;
}

/** Removes the hold this process set (or any hold, with any: true). False when there was none of its own. Never throws. */
export function clearHold({ dir, pid = process.pid, any = false } = {}) {
  const f = folders(dir ?? leasesDir()), hold = holdOf(f);
  if (!hold || (!any && hold.pid !== pid)) return false;
  try { fs.unlinkSync(hold.file); } catch { return false; }
  note(f, { event: 'hold-released', pid: hold.pid, by: hold.by });
  return true;
}

/** The leases in the way of a taker of this class: any when the class runs alone, any that runs alone, or its own class at its limit. */
function blockersFor(cls, others) {
  const rule = JOB_CLASSES[cls];
  const apart = others.filter((o) => rule.alone || JOB_CLASSES[o.class]?.alone !== false);
  if (apart.length) return apart;
  const same = others.filter((o) => o.class === cls);
  return same.length >= rule.limit ? same : [];
}

/** Removes a lease nobody holds (one remover wins, see the top of this file) and records the takeover. */
function recover(ctx, entry, reason) {
  try { fs.unlinkSync(entry.file); } catch { return false; }
  ctx.suspects.delete(entry.id);
  const r = entry.record ?? {};
  const took = { id: entry.id, class: entry.class, pid: r.pid ?? null, label: r.label ?? '', command: r.command ?? '', cwd: r.cwd ?? '', began: r.began ?? null, reason, at: iso() };
  ctx.recovered.push(took);
  note(ctx.f, { event: 'recovered', ...took, by: { pid: process.pid, label: ctx.label } });
  return true;
}

/** Looks at every lease but the taker's own, removes those nobody holds, and returns the rest. */
function sweep(ctx, now = Date.now()) {
  const kept = [];
  for (const entry of heldEntries(ctx.f)) {
    if (entry.id === ctx.id) continue;
    const a = assess(entry, now);
    if (a.state === 'gone') { if (recover(ctx, entry, a.reason)) continue; }
    else if (a.state === 'silent') {
      // the second look: the same old heartbeat, still there after the holder had time for two more
      const seen = ctx.suspects.get(entry.id);
      if (!seen || seen.mtimeMs !== entry.mtimeMs) ctx.suspects.set(entry.id, { mtimeMs: entry.mtimeMs, since: mono() });
      else if (mono() - seen.since >= a.confirmMs && recover(ctx, entry, a.reason)) continue;
    } else ctx.suspects.delete(entry.id);
    kept.push(entry);
  }
  return kept;
}

/** The queue, oldest first, without the waiters that are gone (their files are removed: each has a name of its own). */
function queue(f, now = Date.now()) {
  const live = [];
  for (const entry of waitingEntries(f)) {
    if (ticketLive(entry, now)) live.push(entry);
    else { try { fs.unlinkSync(entry.file); } catch { /* already removed */ } try { fs.unlinkSync(path.join(f.cancel, entry.id)); } catch { /* none */ } }
  }
  return live;
}

/** Leftovers of processes that ended between two steps: part-written files and cancel requests nobody will read. */
function tidy(f, now = Date.now()) {
  for (const [folder, limit] of [[f.tmp, 60_000], [f.cancel, 10 * 60_000]]) {
    let names = [];
    try { names = fs.readdirSync(folder); } catch { /* not there */ }
    for (const name of names) { try { const file = path.join(folder, name); if (now - fs.statSync(file).mtimeMs > limit) fs.unlinkSync(file); } catch { /* gone */ } }
  }
}

/** Writes a file whole and then gives it its name, so no reader sees part of it. */
function place(f, id, file, record) {
  const tmp = path.join(f.tmp, `${id}.json`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
    throw unusable(f, error);
  }
}

/** The claim described at the top of this file: my file first, then one listing, and I stay only if nothing is in my way. */
function claim(ctx) {
  ctx.record.began = iso();
  if (ctx.recovered.length) ctx.record.tookOver = ctx.recovered.slice(-4);
  place(ctx.f, ctx.id, ctx.file, ctx.record);
  // everything else there counts, held or not: a lease nobody holds is removed by the next look, never passed over here
  const blockers = blockersFor(ctx.class, heldEntries(ctx.f).filter((e) => e.id !== ctx.id));
  if (!blockers.length) return { ok: true };
  try { fs.unlinkSync(ctx.file); } catch { /* removed already */ }
  return { ok: false, blockers };
}

const BEAT = `const { parentPort, workerData } = require('node:worker_threads'); const fs = require('node:fs');
const timer = setInterval(() => { try { const now = new Date(); fs.utimesSync(workerData.file, now, now); } catch (error) { if (error.code === 'ENOENT') { clearInterval(timer); parentPort.postMessage('lost'); } } }, workerData.every);`;

/** The heartbeat: the lease file's modified time, set from a thread of its own so a busy main thread still beats. */
function startHeartbeat(file, every, onLost) {
  const here = () => {
    const timer = setInterval(() => { try { const now = new Date(); fs.utimesSync(file, now, now); } catch (error) { if (error.code === 'ENOENT') { clearInterval(timer); onLost(); } } }, every);
    timer.unref();
    return () => clearInterval(timer);
  };
  try {
    const worker = new Worker(BEAT, { eval: true, workerData: { file, every } });
    worker.unref();
    let stop = () => { void worker.terminate(); };
    worker.on('message', (m) => { if (m === 'lost') onLost(); });
    // a thread that could not run: the main thread beats instead
    worker.on('error', () => { stop = here(); });
    return () => stop();
  } catch { return here(); }
}

const live = new Set();
let hooked = false;

function granted(ctx, waitedMs, waitedFor) {
  let released = false, lost = false, stopBeat = () => undefined;
  const handlers = [];
  const markLost = () => {
    if (lost || released) return;
    lost = true; stopBeat(); live.delete(lease);
    note(ctx.f, { event: 'lost', id: ctx.id, class: ctx.class, pid: process.pid, label: ctx.label });
    for (const fn of handlers.splice(0)) { try { fn(); } catch { /* the holder's own handler */ } }
  };
  const lease = {
    id: ctx.id, class: ctx.class, file: ctx.file, record: ctx.record, inherited: false, waitedMs, waitedFor, tookOver: [...ctx.recovered],
    /** True once this lease was taken over: the holder stopped beating for over a minute while its process was still there. */
    get lost() {
      // only a file that is not there: one that cannot be read this moment (a scanner has it) is still this holder's
      if (!lost && !released) { try { fs.statSync(ctx.file); } catch (error) { if (error.code === 'ENOENT') markLost(); } }
      return lost;
    },
    onLost(fn) { if (lost) fn(); else handlers.push(fn); },
    /** Removes this holder's own lease. Works once; false when the lease was no longer this holder's. Never throws. */
    release() {
      if (released) return false;
      released = true; stopBeat(); live.delete(lease);
      if (lost) return false;
      for (let attempt = 0; ; attempt++) {
        try {
          fs.unlinkSync(ctx.file);
          note(ctx.f, { event: 'released', id: ctx.id, class: ctx.class, pid: process.pid, label: ctx.label, heldMs: Date.now() - Date.parse(ctx.record.began) });
          return true;
        } catch (error) {
          if (error.code === 'ENOENT') { lost = true; return false; }
          // a scanner has the file open for a moment; after that the lease is left to be recovered when this process ends
          if (attempt >= 5) return false;
          sleepSync(25);
        }
      }
    },
  };
  if (ctx.heartbeat) stopBeat = startHeartbeat(ctx.file, ctx.record.heartbeatMs, markLost);
  live.add(lease);
  // every way a process ends that still runs code; a kill leaves the file, which the next taker recovers
  if (!hooked) { hooked = true; process.on('exit', () => { for (const held of [...live]) held.release(); }); }
  note(ctx.f, { event: 'granted', id: ctx.id, class: ctx.class, pid: process.pid, label: ctx.label, waitedMs: Math.round(waitedMs) });
  return lease;
}

/** A job started by a lease holder runs inside that lease: it takes none of its own, and its release is the holder's. */
function inherited(entry) {
  return { id: entry.id, class: entry.class, file: entry.file, record: entry.record, inherited: true, waitedMs: 0, waitedFor: [], tookOver: [], lost: false, onLost() {}, release() { return false; } };
}

/**
 * Takes a lease of a class, waiting its turn. Resolves with the lease: { id, class, record, waitedMs, waitedFor,
 * tookOver, inherited, lost, onLost(fn), release() }. Rejects with a LeaseError: TIMEOUT when waitMs runs out (its
 * message and its holders and ahead say who is in the way), CANCELLED when signal aborts or job.mjs cancel names this
 * waiter, NESTED when the job already runs inside a lease that would keep it out for ever.
 *
 * The queue is first come, first served across classes: only the oldest waiter tries, so a full suite is not kept
 * waiting by quick checks that arrive after it, and the quick checks behind it start together when it is done.
 * heartbeat false is for tests that stand in for a holder that has stopped beating.
 */
export async function acquire({ class: cls, label, command, cwd = process.cwd(), dir, env = process.env, waitMs = DEFAULT_WAIT_MS, limitMs, signal, onWait, pollMs = POLL_MS, heartbeatMs = HEARTBEAT_MS, staleAfterMs = STALE_AFTER_MS, heartbeat = true } = {}) {
  if (!Object.hasOwn(JOB_CLASSES, cls ?? '')) throw new LeaseError('BAD_REQUEST', `Unknown job class "${cls}". The classes are ${Object.keys(JOB_CLASSES).join(' and ')}.`);
  const f = folders(dir ?? leasesDir(env)), id = randomUUID();
  ensure(f);
  const who = { pid: process.pid, host: os.hostname(), label: text(label, 120), command: text(command, 400), cwd: path.resolve(cwd) };
  const ctx = {
    f, id, class: cls, label: who.label, heartbeat, file: path.join(f.held, `${cls}.${id}.json`), suspects: new Map(), recovered: [],
    record: { v: 1, id, class: cls, ...who, began: '', heartbeatMs: positive(heartbeatMs, HEARTBEAT_MS), staleAfterMs: positive(staleAfterMs, STALE_AFTER_MS), ...(positive(limitMs, 0) ? { limitMs } : {}) },
  };

  const parent = env[LEASE_ENV] ? heldEntries(f).find((e) => e.id === env[LEASE_ENV] && assess(e).state !== 'gone') : undefined;
  if (parent) {
    if (JOB_CLASSES[parent.class]?.alone !== false || parent.class === cls && !JOB_CLASSES[cls].alone) return inherited(parent);
    if (JOB_CLASSES[cls].alone) throw new LeaseError('NESTED', `This job runs inside a ${parent.class} lease (${describeHolder(holderView(parent))}) and asks for an ${cls} one, which waits until no other lease is held: it would wait for itself. Run it by itself.`);
  }

  const started = mono(), since = Date.now(), waited = new Map();
  const ticket = path.join(f.waiting, `${String(since).padStart(13, '0')}.${id}.json`), ticketName = path.basename(ticket), cancelFile = path.join(f.cancel, id);
  const ticketRecord = { v: 1, id, class: cls, ...who, since: iso(since) };
  let queued = false, told = '';
  const leave = () => { if (queued) { queued = false; try { fs.unlinkSync(ticket); } catch { /* removed already */ } } try { fs.unlinkSync(cancelFile); } catch { /* none */ } };
  try {
    for (;;) {
      if (signal?.aborted) throw new LeaseError('CANCELLED', `Stopped waiting for the ${cls} lease: cancelled.`);
      if (queued && fs.existsSync(cancelFile)) throw new LeaseError('CANCELLED', `Stopped waiting for the ${cls} lease: cancelled with job.mjs cancel.`);
      const now = Date.now();
      // my place in the queue: touched each look, and put back if it was removed while this process did not run
      if (queued) { try { fs.utimesSync(ticket, new Date(now), new Date(now)); } catch { place(f, id, ticket, ticketRecord); } }
      const others = sweep(ctx, now);
      const ahead = queue(f, now).filter((t) => t.id !== id && (!queued || t.name < ticketName));
      // the pause's hold is in every taker's way: no lease is granted while it is in force, and the queue keeps its order
      const hold = holdInForce(f, now, { pid: process.pid, label: who.label });
      let blockers = blockersFor(cls, others);
      if (!hold && !ahead.length && !blockers.length) {
        const tried = claim(ctx);
        if (tried.ok) { leave(); return granted(ctx, mono() - started, [...waited.values()]); }
        blockers = tried.blockers;
      }
      const holders = blockers.map((e) => holderView(e, now)), queuedAhead = ahead.map((t, i) => waiterView(t, i + 1));
      // A file can become unreadable as Windows removes it. Remember the last
      // readable holder for the receipt only. Admission still uses this poll.
      for (const h of holders) {
        if (h.pid !== null || !waited.has(h.id)) waited.set(h.id, h);
      }
      const paused = hold ? `Heavy jobs are held by ${describeHold(hold, now)}: none starts until it is released. ` : '';
      if (mono() - started >= waitMs) {
        const inWay = `${holders.length ? `It is held by ${holders.map((h) => describeHolder(h, now)).join('; ')}.` : hold ? 'No lease is in its way.' : 'No lease is in its way now.'}${queuedAhead.length ? ` Ahead of it in the queue: ${queuedAhead.map((w) => describeHolder(w, now)).join('; ')}.` : ''}`;
        note(f, { event: 'timed-out', id, class: cls, pid: process.pid, label: who.label, waitedMs: Math.round(mono() - started), holders: holders.map((h) => h.pid), ...(hold ? { hold: true } : {}) });
        throw new LeaseError('TIMEOUT', `${waitMs > 0 ? `Gave up after ${ago(mono() - started)} waiting for` : 'Could not take'} the ${cls} lease. ${paused}${inWay}`, { holders, ahead: queuedAhead, ...(hold ? { hold: holdView(hold) } : {}) });
      }
      if (!queued) { place(f, id, ticket, ticketRecord); queued = true; }
      const sign = `${holders.map((h) => h.id).join()}|${queuedAhead.map((w) => w.id).join()}|${hold ? `${hold.pid}:${hold.level}` : ''}`;
      if (sign !== told) {
        told = sign;
        try { onWait?.({ holders, ahead: queuedAhead, ...(hold ? { hold: holdView(hold) } : {}), text: `${paused}${holders.length ? `Held by ${holders.map((h) => describeHolder(h, now)).join('; ')}.` : hold ? '' : 'No lease is in its way now.'}${queuedAhead.length ? ` ${queuedAhead.length} ahead in the queue: ${queuedAhead.map((w) => describeHolder(w, now)).join('; ')}.` : ''}`.trim() }); } catch { /* the caller's own printing */ }
      }
      await pause(Math.min(Math.max(10, waitMs - (mono() - started)), pollMs * (0.8 + 0.4 * Math.random())), signal);
    }
  } catch (error) {
    leave();
    if (error instanceof LeaseError && error.code === 'CANCELLED') note(f, { event: 'cancelled', id, class: cls, pid: process.pid, label: who.label });
    throw error;
  }
}

/** Who holds what and who waits, read without changing anything. A folder that does not exist yet reads as empty. */
export function status({ dir, now = Date.now() } = {}) {
  const f = folders(dir ?? leasesDir());
  const leases = heldEntries(f).map((e) => holderView(e, now)).sort((a, b) => String(a.began).localeCompare(String(b.began)));
  const waiters = waitingEntries(f).filter((t) => ticketLive(t, now)).map((t, i) => waiterView(t, i + 1));
  const classes = Object.entries(JOB_CLASSES).map(([name, c]) => ({ name, limit: c.limit, alone: c.alone, about: c.about, held: leases.filter((l) => l.class === name && l.state !== 'gone').length }));
  const hold = holdOf(f, now);
  return { dir: f.dir, at: iso(now), heartbeatMs: HEARTBEAT_MS, staleAfterMs: STALE_AFTER_MS, classes, leases, waiters, ...(hold ? { hold: holdView(hold) } : {}), recent: recent(f, 12) };
}

/**
 * Removes what a crash left: leases whose process is gone at once, and leases with no heartbeat after the second look
 * (which this waits for). A lease a running process still beats on is left alone and returned in kept.
 */
export async function releaseStale({ dir, label = 'job.mjs release --stale', onWait } = {}) {
  const f = folders(dir ?? leasesDir());
  const ctx = { f, id: '', label, suspects: new Map(), recovered: [] };
  let kept = sweep(ctx);
  const doubt = Math.max(0, ...kept.map((e) => assess(e)).filter((a) => a.state === 'silent').map((a) => a.confirmMs));
  if (doubt) {
    try { onWait?.(doubt); } catch { /* the caller's own printing */ }
    await pause(doubt + 200);
    kept = sweep(ctx);
  }
  const before = waitingEntries(f).length, waiting = queue(f).length;
  tidy(f);
  // a pause's hold whose service is gone or silent goes too; one a running service still beats on is only reported
  const hold = holdOf(f), lapsed = hold?.state === 'lapsed';
  if (lapsed) holdInForce(f, Date.now(), { pid: process.pid, label });
  return { dir: f.dir, released: ctx.recovered, kept: kept.map((e) => holderView(e)), waitersRemoved: before - waiting, ...(hold ? { hold: { ...holdView(hold), cleared: lapsed } } : {}) };
}

/** Asks one waiter, named by its id or the start of it, to stop. It does at its next look; one that is gone is removed. */
export function cancelWaiter(idOrStart, { dir } = {}) {
  const f = folders(dir ?? leasesDir()), wanted = String(idOrStart ?? '').toLowerCase();
  const found = wanted.length < 6 ? [] : waitingEntries(f).filter((t) => t.id.startsWith(wanted));
  if (found.length !== 1) return { cancelled: false, matches: found.length };
  const entry = found[0], waiter = waiterView(entry, 0);
  if (ticketLive(entry, Date.now())) { fs.mkdirSync(f.cancel, { recursive: true }); fs.writeFileSync(path.join(f.cancel, entry.id), iso()); }
  else { try { fs.unlinkSync(entry.file); } catch { /* removed already */ } }
  note(f, { event: 'cancel-requested', id: entry.id, class: waiter.class, pid: waiter.pid, label: waiter.label, by: { pid: process.pid } });
  return { cancelled: true, waiter };
}

/** Releases a lease on the signals a process can still answer (Ctrl+C, Ctrl+Break, a closed console, terminate), after stop(signal) has ended what the holder started. */
export function releaseOnSignals(lease, stop) {
  const codes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129, SIGBREAK: 149 };
  for (const name of process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(name, () => { try { stop?.(name); } catch { /* the holder's own stop */ } finally { lease.release(); process.exit(codes[name]); } });
  }
}

/**
 * For a script that holds one lease for its whole run (job.mjs run, the check scripts, release.mjs install): takes the
 * lease, saying who it waits for, and releases it however the script ends while it can still run code. stop(why) ends
 * what the script started; it is called on a signal and when the lease is lost. When the lease cannot be had the script
 * ends here: code 75 when the wait ran out, 130 when the wait was interrupted, 2 otherwise.
 */
export async function holdForScript({ say = console.log, stop, ...options }) {
  const waiting = new globalThis.AbortController(), interrupt = () => waiting.abort();
  process.once('SIGINT', interrupt);
  let lease;
  try {
    lease = await acquire({ ...options, signal: waiting.signal, onWait: (w) => say(`Waiting for the ${options.class} lease. ${w.text}`) });
  } catch (error) {
    say(`Not started. ${error instanceof LeaseError ? error.message : `The lease could not be taken: ${error.message}`}`);
    process.exit(error.code === 'TIMEOUT' ? 75 : error.code === 'CANCELLED' ? 130 : 2);
  } finally {
    process.removeListener('SIGINT', interrupt);
  }
  if (lease.inherited) say(`Running inside the ${lease.class} lease its caller holds (${lease.record?.label || `PID ${lease.record?.pid}`}).`);
  else say(`Lease taken: ${lease.class}${lease.waitedFor.length ? `, after ${ago(lease.waitedMs)} waiting for ${lease.waitedFor.map((h) => describeHolder({ ...h, began: null })).join('; ')}` : ''}.`);
  for (const t of lease.tookOver) say(`A lease nobody held was cleared on the way: PID ${t.pid ?? 'unknown'} (${[t.class, t.label].filter(Boolean).join(', ')}), ${t.reason}.`);
  releaseOnSignals(lease, stop);
  lease.onLost(() => { say('The lease was lost: this process did not beat for over a minute and another job took it over. Ending what it started.'); try { stop?.('the lease was lost'); } catch { /* the script's own stop */ } });
  return lease;
}
