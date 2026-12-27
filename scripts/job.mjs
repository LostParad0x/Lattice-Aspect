#!/usr/bin/env node
// Runs a heavy command under the machine-wide lease (upgrade plan 1.1, 2026-11-10). The lease itself, its classes and
// how it survives a crash are in scripts/job-lease.mjs; read its first comment before changing either file.
//
//   node scripts/job.mjs run --class exclusive|light --label "<who and what>" [--minutes 30] [--wait 30] -- <command...>
//   node scripts/job.mjs status [--json]
//   node scripts/job.mjs release --stale
//   node scripts/job.mjs cancel <waiter id>
//
// run waits its turn (saying who holds the lease and who is ahead), runs the command with a hard time limit, and
// releases the lease when the command ends, fails, runs over its limit or is interrupted (Ctrl+C). --minutes is the
// command's limit (30, at most 240); --wait is how long to wait for the lease (30 minutes, 0 to refuse at once). It ends
// with the command's own code, or 124 when the command ran over its limit, 75 when the wait ran out, 130 when it was
// interrupted or cancelled, 70 when the lease was lost, 2 when it could not start. The command is given as it would be
// typed; put it in one pair of quotes when it has quotes of its own. It gets no input (stdin), and its output is passed
// on through this process, so it does not see a terminal.
//
// The command runs under a small guard process that this one starts and holds a pipe to. If this process is killed, the
// pipe closes and the guard ends the command and what it started, so a killed wrapper leaves no heavy command running
// with neither its lease nor its time limit. The lease itself is then cleared by the next taker (its process is gone).
// The guard is started detached, and that is what lets it do this on Windows (measured 2026-11-10): Node ends a killed
// process's own children with it, the guard included unless it is detached, but not what a shell between them started,
// which is where the command is. Ended alone, the guard takes the shell with it and leaves the command; nothing here
// covers that.
//
// status changes nothing. release --stale removes only leases nobody holds: a lease a running process still beats on is
// released by ending that process, never from here. Worst case of run: one command tree for --minutes.
import { spawn } from 'node:child_process';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { JOB_CLASSES, LEASE_ENV, ago, cancelWaiter, describeHold, describeHolder, endTree, holdForScript, releaseStale, status } from './job-lease.mjs';

const args = process.argv.slice(2), verb = args[0];
const cut = args.indexOf('--');
const options = cut < 0 ? args.slice(1) : args.slice(1, cut), rest = cut < 0 ? [] : args.slice(cut + 1);
const opt = (name) => { const i = options.indexOf(`--${name}`); return i >= 0 && options[i + 1] !== undefined && !options[i + 1].startsWith('--') ? options[i + 1] : undefined; };
const minutesOf = (name, fallback, max, zero = false) => { const v = Number(opt(name)); return Number.isFinite(v) && (v > 0 || zero && v === 0) && opt(name) !== undefined ? Math.min(max, v) : fallback; };
const say = (line) => console.error(`[job] ${line}`);
const USAGE = `Usage:
  node scripts/job.mjs run --class ${Object.keys(JOB_CLASSES).join('|')} --label "<who and what>" [--minutes 30] [--wait 30] -- <command...>
  node scripts/job.mjs status [--json]
  node scripts/job.mjs release --stale
  node scripts/job.mjs cancel <waiter id>
${Object.entries(JOB_CLASSES).map(([name, c]) => `  ${name}: ${c.about}`).join('\n')}`;

async function run() {
  const cls = opt('class');
  if (!Object.hasOwn(JOB_CLASSES, cls ?? '') || !rest.length) { console.error(USAGE); process.exit(2); }
  // one argument is a command line as typed; several are joined, quoting the ones a shell would split
  const line = rest.length === 1 ? rest[0] : rest.map((a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)).join(' ');
  const minutes = minutesOf('minutes', 30, 240), wait = minutesOf('wait', 30, 240, true);
  let child, why = '';
  // the guard and everything under it, by the id of the process this one started
  const stop = (reason) => { why ||= reason; if (child?.pid && child.exitCode === null && child.signalCode === null) endTree(child.pid); };
  const lease = await holdForScript({ class: cls, label: opt('label') ?? line.slice(0, 60), command: line, cwd: process.cwd(), waitMs: wait * 60_000, limitMs: minutes * 60_000, say, stop });
  const began = Date.now();
  // the guard (below) runs the command; the command and what it starts are told which lease they run inside
  child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'guard', line], { stdio: ['pipe', 'pipe', 'pipe'], detached: true, env: { ...process.env, [LEASE_ENV]: lease.id }, windowsHide: true });
  child.stdin.on('error', () => undefined);
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  const limit = setTimeout(() => { say(`Over its time limit of ${minutes} min: ending the command.`); stop('time limit'); }, minutes * 60_000);
  const code = await new Promise((resolve) => {
    child.on('error', (error) => { say(`The command could not be started: ${error.message}`); resolve(127); });
    // its output first: until the pipes close, or half a second after it ended when something it left still holds them
    child.on('exit', (exit, signal) => { const done = () => resolve(exit ?? (signal ? 137 : 1)); child.on('close', done); setTimeout(done, 500); });
  });
  clearTimeout(limit);
  const mine = lease.release();
  say(`${why ? `Ended (${why})` : `Finished with code ${code}`} after ${ago(Date.now() - began)}; the lease ${lease.inherited ? 'stays with the job this ran inside' : mine ? 'is released' : 'was no longer this job\'s'}.`);
  process.exit(why === 'time limit' ? 124 : why === 'the lease was lost' ? 70 : why ? 130 : code);
}

/**
 * The guard: runs the command, and ends it and what it started when the wrapper's pipe closes (the wrapper is gone) or
 * a signal arrives. On Windows that is the command's tree by its id; elsewhere the guard leads a process group of its
 * own (it was started detached) with the command in it, and ends the group.
 */
function guard() {
  const child = spawn(args[1] ?? '', { shell: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, env: process.env });
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') endTree(child.pid);
    else { try { process.kill(-process.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
  };
  process.stdin.on('end', end).on('close', end).on('error', end);
  process.stdin.resume();
  for (const name of process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, end);
  child.on('error', (error) => { say(`The command could not be started: ${error.message}`); process.exit(127); });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 137 : 1); process.stdin.destroy(); });
}

function show() {
  const s = status();
  if (options.includes('--json')) { console.log(JSON.stringify(s, null, 1)); return; }
  const now = Date.now();
  console.log(`Heavy-job leases in ${s.dir}`);
  console.log(`  ${s.classes.map((c) => `${c.name}: ${c.held} of ${c.limit} held`).join(' · ')}`);
  // the pause's hold (upgrade plan 1.2): set and released in Agentic OS, never from here
  if (s.hold) console.log(s.hold.state === 'in force' ? `Held by ${describeHold(s.hold, now)}: no lease is granted until it is released in Lattice Aspect. Jobs that hold a lease run on.` : `A pause's hold is left over (${s.hold.note}): the next job to ask for a lease, or release --stale, clears it.`);
  console.log(s.leases.length ? 'Held:' : 'Held: none.');
  for (const l of s.leases) console.log(`  ${describeHolder(l, now)}${l.state === 'held' ? '' : l.state === 'gone' ? ' (nobody holds it: the next taker, or release --stale, clears it)' : ' (no heartbeat: cleared if it stays silent)'}  id ${l.id.slice(0, 8)}`);
  console.log(s.waiters.length ? 'Waiting, first in line first:' : 'Waiting: none.');
  for (const w of s.waiters) console.log(`  ${w.position}. ${describeHolder(w, now)}  id ${w.id.slice(0, 8)}`);
  const trouble = s.recent.filter((e) => ['recovered', 'timed-out', 'lost'].includes(e.event)).slice(-5);
  if (trouble.length) console.log('Recent:');
  for (const e of trouble) console.log(`  ${e.at} ${e.event === 'recovered' ? `took over from PID ${e.pid ?? 'unknown'} (${[e.class, e.label].filter(Boolean).join(', ')}): ${e.reason}` : e.event === 'lost' ? `PID ${e.pid} (${[e.class, e.label].filter(Boolean).join(', ')}) lost its lease` : `PID ${e.pid} (${[e.class, e.label].filter(Boolean).join(', ')}) ${(e.waitedMs ?? 0) < 1000 ? 'was refused at once, the lease being held' : `gave up waiting after ${ago(e.waitedMs)}`}`}`);
}

async function release() {
  if (!options.includes('--stale')) {
    console.error('Only leases nobody holds are released from here: node scripts/job.mjs release --stale.\nA lease a running process still holds is released when that process ends; to end it, stop that process by its PID (node scripts/job.mjs status).');
    process.exit(2);
  }
  const r = await releaseStale({ onWait: (ms) => console.log(`A lease has no heartbeat; looking again in ${ago(ms)}…`) });
  console.log(r.released.length ? `Released ${r.released.length} lease${r.released.length === 1 ? '' : 's'} nobody held:` : 'No lease was stale.');
  for (const t of r.released) console.log(`  PID ${t.pid ?? 'unknown'} (${[t.class, t.label].filter(Boolean).join(', ')})${t.command ? `: \`${t.command}\`` : ''}: ${t.reason}`);
  if (r.waitersRemoved) console.log(`Removed ${r.waitersRemoved} waiter${r.waitersRemoved === 1 ? '' : 's'} whose process was gone.`);
  if (r.hold) console.log(r.hold.cleared ? `Cleared a pause's hold nobody held any more (${r.hold.note}).` : `Left as it is: ${describeHold(r.hold)} is in force. Release the pause in Lattice Aspect.`);
  if (r.kept.length) console.log('Left as they are (still held):');
  for (const l of r.kept) console.log(`  ${describeHolder(l)}`);
}

function cancel() {
  const r = cancelWaiter(args[1]);
  if (!r.cancelled) { console.error(r.matches ? `${r.matches} waiters start with "${args[1]}"; give more of the id.` : `No waiter's id starts with "${args[1] ?? ''}" (at least six characters; see node scripts/job.mjs status).`); process.exit(2); }
  console.log(`Asked to stop waiting: ${describeHolder(r.waiter)}`);
}

if (verb === 'run') await run();
else if (verb === 'guard') guard();
else if (verb === 'status') show();
else if (verb === 'release') await release();
else if (verb === 'cancel') cancel();
else { console.error(USAGE); process.exit(verb ? 2 : 0); }
