import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PauseControl, type PauseSource, type SourceWork } from '../pause/control.js';
import { leaseHold, mayHoldLeases } from '../pause/lease-hold.js';
import type { PauseChange, PauseObserved } from '../../shared/pause.js';
import { tmpDir, waitFor } from './helpers.js';
// @ts-expect-error plain JavaScript script, not part of the server build
import { acquire, clearHold, describeHold, releaseStale, setHold, status as leaseStatus } from '../../scripts/job-lease.mjs';

/**
 * Pause everything (upgrade plan 1.2, 2026-11-10): the control by itself, over stand-in services. Nothing here starts a
 * process, a turn or an agent: a stand-in "piece of work" is a line in a list. The lease folders are the test's own.
 */
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROBIN = 'Robin (in Lattice Aspect on this PC)';

/** A stand-in service: what it runs and holds, and a record of what it was asked. */
class StandIn implements PauseSource {
  items: SourceWork[] = [];
  asked: string[] = []; forced: string[] = []; resumed = 0; refuseCancel?: string;
  private outcomes = new Map<string, string>();
  constructor(readonly name = 'fake') {}
  work() { return this.items.map((i) => ({ ...i })); }
  cancel(id: string) { if (this.refuseCancel) throw new Error(this.refuseCancel); this.asked.push(id); return 'interrupt sent'; }
  async force(id: string) { this.forced.push(id); this.end(id, 'was ended by force'); return { ended: true }; }
  outcome(id: string) { return this.outcomes.get(id); }
  resume() { this.resumed += 1; }
  end(id: string, outcome = 'finished') { this.items = this.items.filter((i) => i.id !== id); this.outcomes.set(id, outcome); }
}
const turn = (id: string, extra: Partial<SourceWork> = {}): SourceWork => ({ id, kind: 'managed-turn', title: `Agent ${id.toUpperCase()}`, startedBy: 'You', since: '2026-11-10T09:59:00.000Z', phase: 'running', cooperative: true, ...extra });
const held = (id: string, extra: Partial<SourceWork> = {}): SourceWork => ({ id, kind: 'queued-message', title: `Message ${id.toUpperCase()}`, startedBy: 'You', phase: 'held', ...extra });

function fixture(opts: { observed?: PauseObserved[]; dataDir?: string } = {}) {
  const clock = { t: Date.parse('2026-11-10T10:00:00.000Z') }, changes: PauseChange[] = [];
  const source = new StandIn(), dataDir = opts.dataDir ?? tmpDir('aos-pause-');
  const make = () => {
    const control = new PauseControl(dataDir, { now: () => clock.t, forceGraceMs: 10_000, onChange: (c) => changes.push(c), ...(opts.observed ? { observed: () => ({ at: clock.t, sessions: opts.observed! }) } : {}) });
    control.attach([source]);
    return control;
  };
  return { pause: make(), make, source, clock, changes, dataDir, byId: (control: PauseControl, id: string) => control.status().work.find((w) => w.id === id) };
}

describe('hold', () => {
  it('nothing is held while it is off, and one sentence says why while it holds', async () => {
    const f = fixture();
    expect(f.pause.holding()).toBeUndefined();
    expect(f.pause.status()).toMatchObject({ level: 'off', work: [], counts: { running: 0, held: 0 } });
    await f.pause.setLevel('hold', ROBIN);
    expect(f.pause.holding()).toMatch(/^Lattice Aspect is paused \(holding new work\) since .+, by Robin \(in Lattice Aspect on this PC\): nothing new starts until the pause is released\.$/);
    expect(f.pause.status()).toMatchObject({ level: 'hold', by: ROBIN, since: '2026-11-10T10:00:00.000Z', holding: f.pause.holding() });
  });

  it('work in flight carries on and nothing is asked of it; held work is listed as held, with what holds it and who started it', async () => {
    const f = fixture();
    f.source.items = [turn('a'), held('b', { startedBy: 'Aura (ChatGPT), through the MCP gateway' }), held('c', { detail: "Queued for its agent's next turn." })];
    await f.pause.setLevel('hold', ROBIN);
    const s = f.pause.status();
    expect(s.counts).toEqual({ running: 1, held: 2, draining: 0, cancelling: 0, stopped: 0 });
    expect(f.byId(f.pause, 'fake:a')).toMatchObject({ state: 'running', kind: 'managed-turn', title: 'Agent A', startedBy: 'You' });
    expect(f.byId(f.pause, 'fake:b')).toMatchObject({ state: 'held', startedBy: 'Aura (ChatGPT), through the MCP gateway', detail: 'Held by the pause; it goes out when the pause is released.' });
    expect(f.byId(f.pause, 'fake:c')).toMatchObject({ state: 'held', detail: "Queued for its agent's next turn." });
    expect(f.source.asked).toEqual([]);
    expect(f.source.forced).toEqual([]);
    // no forced end is offered at this level
    expect(f.byId(f.pause, 'fake:a')?.force).toBeUndefined();
  });

  it('a Team Run hands out nothing while the pause holds, and a drain does not wait for it', async () => {
    const f = fixture();
    f.source.items = [{ id: 'r', kind: 'team-run', title: 'Team Run of Builders', startedBy: 'You', phase: 'running', dispatcher: true, cooperative: true }];
    expect(f.byId(f.pause, 'fake:r')).toMatchObject({ state: 'running' });
    await f.pause.setLevel('drain', ROBIN);
    expect(f.byId(f.pause, 'fake:r')).toMatchObject({ state: 'held', detail: 'It hands out nothing while the pause holds, and carries on when the pause is released.' });
    expect(f.pause.status().drained).toEqual({ at: '2026-11-10T10:00:00.000Z' });
  });
});

describe('drain', () => {
  it('shows what is still running, each piece as it ends, and when the last one ended', async () => {
    const f = fixture();
    f.source.items = [turn('a'), turn('b'), held('q')];
    await f.pause.setLevel('drain', ROBIN);
    expect(f.pause.status()).toMatchObject({ level: 'drain', counts: { draining: 2, held: 1, stopped: 0 } });
    expect(f.pause.status().drained).toBeUndefined();
    expect(f.source.asked).toEqual([]);

    f.clock.t += 60_000; f.source.end('a');
    let s = f.pause.status();
    expect(s.counts).toMatchObject({ draining: 1, stopped: 1 });
    expect(f.byId(f.pause, 'fake:a')).toMatchObject({ state: 'stopped', endedAt: '2026-11-10T10:01:00.000Z', outcome: 'finished', detail: 'It finished.' });
    expect(s.drained).toBeUndefined();

    f.clock.t += 30_000; f.source.end('b', 'failed');
    s = f.pause.status();
    expect(s.counts).toMatchObject({ draining: 0, stopped: 2, held: 1 });
    expect(s.drained).toEqual({ at: '2026-11-10T10:01:30.000Z', last: 'Agent B' });
    // what was held is still there, untouched
    expect(f.byId(f.pause, 'fake:q')).toMatchObject({ state: 'held' });
  });

  it('the look that runs while paused notices an ending without anyone asking for the status', async () => {
    const f = fixture();
    f.source.items = [turn('a')];
    await f.pause.setLevel('drain', ROBIN);
    f.clock.t += 5_000; f.source.end('a');
    f.pause.tick();
    f.clock.t += 60_000;
    expect(f.pause.status().drained).toEqual({ at: '2026-11-10T10:00:05.000Z', last: 'Agent A' });
  });
});

describe('cancel', () => {
  it('asks each piece in flight once, the cooperative way, says what it did, and leaves alone what has no cooperative stop', async () => {
    const f = fixture();
    f.source.items = [turn('a'), turn('c', { cooperative: false, title: 'One-shot turn', detail: 'It runs as a one-shot CLI process.' }), held('q')];
    const s = await f.pause.setLevel('cancel', ROBIN);
    expect(f.source.asked).toEqual(['a']);
    expect(f.source.forced).toEqual([]);
    expect(s.work.find((w) => w.id === 'fake:a')).toMatchObject({ state: 'cancelling', detail: expect.stringMatching(/^Asked to stop at .+ \(interrupt sent\); not stopped yet\.$/) });
    expect(s.work.find((w) => w.id === 'fake:c')).toMatchObject({ state: 'running', detail: 'It has no cooperative stop. It runs as a one-shot CLI process.' });
    expect(s.work.find((w) => w.id === 'fake:q')).toMatchObject({ state: 'held' });
    expect(s.log.at(-1)).toMatchObject({ from: 'off', to: 'cancel', note: 'Asked to stop: Agent A. No cooperative stop: One-shot turn.' });
    // looking again asks nothing twice
    f.pause.tick(); await f.pause.setLevel('cancel', ROBIN);
    expect(f.source.asked).toEqual(['a']);
    // the piece stops by itself: it is listed as stopped, with how
    f.clock.t += 2_000; f.source.end('a', 'was interrupted');
    expect(f.byId(f.pause, 'fake:a')).toMatchObject({ state: 'stopped', outcome: 'was interrupted' });
  });

  it('a piece that comes into flight while cancelling is asked at the next look, and a refusal to be asked is said and tried again', async () => {
    const f = fixture();
    await f.pause.setLevel('cancel', ROBIN);
    f.source.items = [turn('late')];
    f.source.refuseCancel = 'its runtime is not ready';
    f.pause.tick();
    await waitFor(() => f.byId(f.pause, 'fake:late')?.detail?.includes('could not be asked'));
    expect(f.byId(f.pause, 'fake:late')).toMatchObject({ state: 'running', detail: 'It could not be asked to stop: its runtime is not ready' });
    expect(f.source.asked).toEqual([]);
    f.source.refuseCancel = undefined;
    f.clock.t += 6_000; f.pause.tick();
    await waitFor(() => f.source.asked.length === 1);
    expect(f.byId(f.pause, 'fake:late')).toMatchObject({ state: 'cancelling' });
  });

  it('a stop someone else already asked of a piece counts: it is not asked again', async () => {
    const f = fixture();
    f.source.items = [turn('a', { stopping: true })];
    await f.pause.setLevel('cancel', ROBIN);
    expect(f.source.asked).toEqual([]);
    expect(f.byId(f.pause, 'fake:a')).toMatchObject({ state: 'cancelling', detail: expect.stringContaining('a stop was already asked of it') });
  });
});

describe('force', () => {
  const observed: PauseObserved[] = [{ key: 'claude:11111111-1111-4111-8111-111111111111', title: 'A session in a terminal', runtime: 'Claude', state: 'Working', where: 'a terminal' }];
  const owned = { ok: true, ends: 'its runtime (PID 700001 runtime.exe) and everything that runtime started, as one Windows job of its own' };

  it('is refused below the cancel level, and without naming what to end', async () => {
    const f = fixture({ observed });
    f.source.items = [turn('a', { force: owned })];
    await f.pause.setLevel('hold', ROBIN);
    await expect(f.pause.force(['fake:a'], ROBIN)).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('Set the pause to Cancel first') });
    await f.pause.setLevel('cancel', ROBIN);
    await expect(f.pause.force([], ROBIN)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(f.source.forced).toEqual([]);
  });

  it('is offered only for what its service owns, and only once the piece has had its time to stop', async () => {
    const f = fixture({ observed });
    f.source.items = [turn('a', { force: owned }), turn('b', { force: { ok: false, why: 'its ownership cannot be verified (it does not run in a job of its own)' } }), turn('c', { cooperative: false, force: { ok: true, ends: 'its CLI process (PID 4242)' } })];
    await f.pause.setLevel('cancel', ROBIN);
    f.clock.t += 1_000;
    expect(f.byId(f.pause, 'fake:a')?.force).toEqual({ ok: false, why: 'it was asked to stop 1 s ago and is given 10 s to stop by itself' });
    expect(f.byId(f.pause, 'fake:b')?.force).toEqual({ ok: false, why: 'its ownership cannot be verified (it does not run in a job of its own)' });
    // no cooperative stop at all: nothing to wait for
    expect(f.byId(f.pause, 'fake:c')?.force).toEqual({ ok: true, ends: 'its CLI process (PID 4242)' });
    // too early for the one that was asked: refused, nothing ended
    const early = await f.pause.force(['fake:a'], ROBIN);
    expect(early.ended).toEqual([]);
    expect(early.refused).toEqual([{ id: 'fake:a', title: 'Agent A', why: 'it was asked to stop 1 s ago and is given 10 s to stop by itself' }]);
    expect(f.source.forced).toEqual([]);
    f.clock.t += 10_000;
    expect(f.byId(f.pause, 'fake:a')?.force).toEqual(owned);
  });

  it('ends exactly what was confirmed and owned; anything not owned, not named or only observed is refused by name', async () => {
    const f = fixture({ observed });
    f.source.items = [turn('a', { force: owned }), turn('b', { force: { ok: false, why: 'its ownership cannot be verified (its exact identity was not recorded)' } }), turn('c', { cooperative: false, force: { ok: true, ends: 'its CLI process (PID 4242)' } })];
    await f.pause.setLevel('cancel', ROBIN);
    f.clock.t += 11_000;
    const done = await f.pause.force(['fake:a', 'fake:b', observed[0]!.key, 'fake:gone', 'fake:a'], ROBIN);
    expect(f.source.forced).toEqual(['a']);
    expect(done.ended).toEqual([{ id: 'fake:a', title: 'Agent A', ends: owned.ends }]);
    expect(done.refused).toEqual([
      { id: 'fake:b', title: 'Agent B', why: 'its ownership cannot be verified (its exact identity was not recorded)' },
      { id: observed[0]!.key, title: 'A session in a terminal', why: 'Lattice Aspect did not start it, so it is not ours to stop' },
      { id: 'fake:gone', title: 'fake:gone', why: 'it is not running any more, or is not work Lattice Aspect runs' },
    ]);
    // c was owned and forceable but not named: it still runs
    expect(done.status.work.find((w) => w.id === 'fake:c')).toMatchObject({ state: 'running' });
    expect(done.status.work.find((w) => w.id === 'fake:a')).toMatchObject({ state: 'stopped', outcome: 'was ended by force' });
    expect(done.status).toMatchObject({ level: 'force', by: ROBIN });
    expect(done.status.log.at(-1)).toMatchObject({ from: 'cancel', to: 'force', by: ROBIN, note: expect.stringMatching(/^Ended by force: Agent A \(its runtime .+\)\. Refused: Agent B .+A session in a terminal \(Lattice Aspect did not start it, so it is not ours to stop\)/) });
    // a second forced end of the same piece finds it stopped
    expect((await f.pause.force(['fake:a'], ROBIN)).refused).toEqual([{ id: 'fake:a', title: 'Agent A', why: 'it has already stopped' }]);
  });

  it('lists the sessions Lattice Aspect only observes, and never asks anything of them', async () => {
    const f = fixture({ observed });
    await f.pause.setLevel('cancel', ROBIN);
    expect(f.pause.status().observed).toEqual({ asOf: '2026-11-10T10:00:00.000Z', sessions: observed, more: 0 });
    expect(f.pause.status().work).toEqual([]);
    expect(f.source.asked).toEqual([]);
  });
});

describe('release', () => {
  it('reopens dispatch, tells every service, wakes what waited in place, and forgets the episode', async () => {
    const f = fixture();
    f.source.items = [turn('a'), held('q')];
    await f.pause.setLevel('cancel', ROBIN);
    f.source.end('a', 'was interrupted');
    let open = false;
    void f.pause.whenOpen().then(() => { open = true; });
    await Promise.resolve();
    expect(open).toBe(false);
    const s = await f.pause.setLevel('off', ROBIN);
    await waitFor(() => open);
    expect(f.source.resumed).toBe(1);
    expect(f.pause.holding()).toBeUndefined();
    expect(s).toMatchObject({ level: 'off', counts: { stopped: 0, held: 1 } });
    expect(s.since).toBeUndefined();
    expect(s.log.at(-1)).toMatchObject({ from: 'cancel', to: 'off', note: 'Released. 1 held piece of work may go out now. Nothing cancelled starts again unless you start it.' });
    // nothing was asked of the service beyond the one cancel: the control restarts nothing
    expect(f.source.asked).toEqual(['a']);
    await expect(f.pause.whenOpen()).resolves.toBeUndefined();
  });

  it('a release that comes while a cancel is still asking stands, and both changes are on record in the order they came', async () => {
    const f = fixture();
    let answer!: (done: string) => void;
    f.source.items = [turn('a')];
    f.source.cancel = (id: string) => { f.source.asked.push(id); return new Promise<string>((resolve) => { answer = resolve; }) as never; };
    const cancelling = f.pause.setLevel('cancel', ROBIN);
    await waitFor(() => f.source.asked.length === 1);
    f.clock.t += 1_000;
    const released = await f.pause.setLevel('off', 'Robin (from the tray menu)');
    expect(released.level).toBe('off');
    answer('interrupt sent');
    expect((await cancelling).level).toBe('off');
    expect(f.pause.holding()).toBeUndefined();
    expect(f.source.resumed).toBe(1);
    expect(f.pause.status().log.map((c) => [c.from, c.to, c.note])).toEqual([
      ['off', 'cancel', 'Asked to stop: Agent A.'],
      ['cancel', 'off', 'Released. Nothing was held. Nothing cancelled starts again unless you start it.'],
    ]);
    // and a forced end confirmed before that release ends nothing once it is released
    await expect(f.pause.force(['fake:a'], ROBIN)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('refuses a level that is not one of its own', async () => {
    const f = fixture();
    await expect(f.pause.setLevel('force' as never, ROBIN)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(f.pause.setLevel('stop' as never, ROBIN)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(f.pause.current).toBe('off');
  });
});

describe('the record of changes', () => {
  it('says who, when, from what to what, and what was running at that moment', async () => {
    const f = fixture();
    f.source.items = [turn('a', { startedBy: 'The Team Run of team "Builders", which you started' }), held('q')];
    await f.pause.setLevel('hold', ROBIN);
    f.clock.t += 60_000;
    await f.pause.setLevel('hold', ROBIN); // the same level again is not a change
    await f.pause.setLevel('drain', 'Robin (from the tray menu)');
    f.clock.t += 60_000; f.source.end('a');
    await f.pause.setLevel('off', 'Robin (through remote access, on iPad)');
    const log = f.pause.status().log;
    expect(log.map((c) => [c.at, c.by, c.from, c.to])).toEqual([
      ['2026-11-10T10:00:00.000Z', ROBIN, 'off', 'hold'],
      ['2026-11-10T10:01:00.000Z', 'Robin (from the tray menu)', 'hold', 'drain'],
      ['2026-11-10T10:02:00.000Z', 'Robin (through remote access, on iPad)', 'drain', 'off'],
    ]);
    expect(log[0]).toMatchObject({ counts: { running: 1, held: 1 }, running: [{ kind: 'managed-turn', title: 'Agent A', state: 'running', startedBy: 'The Team Run of team "Builders", which you started' }, { kind: 'queued-message', title: 'Message Q', state: 'held', startedBy: 'You' }] });
    // at the release: the turn had ended, the message was still held
    expect(log[2]).toMatchObject({ counts: { stopped: 1, held: 1 }, running: [{ title: 'Message Q', state: 'held' }] });
    expect(f.changes).toEqual(log);
  });

  it('keeps at most 40 pieces of a snapshot and says how many more there were', async () => {
    const f = fixture();
    f.source.items = Array.from({ length: 45 }, (_, i) => held(`m${i}`));
    await f.pause.setLevel('hold', ROBIN);
    expect(f.pause.status().log[0]).toMatchObject({ more: 5, counts: { held: 45 } });
    expect(f.pause.status().log[0]!.running).toHaveLength(40);
  });
});

describe('the level survives a restart', () => {
  it('a service that was paused when it closed opens paused and says so, with its record; a release is remembered too', async () => {
    const f = fixture();
    f.source.items = [turn('a')];
    await f.pause.setLevel('drain', ROBIN);
    await f.pause.stop();
    f.clock.t += 3_600_000;
    const again = f.make();
    expect(again.current).toBe('drain');
    expect(again.holding()).toMatch(/paused \(draining\) since .+, by Robin/);
    expect(again.status()).toMatchObject({ level: 'drain', restored: true, since: '2026-11-10T10:00:00.000Z', by: ROBIN });
    expect(again.status().log).toHaveLength(1);
    await again.setLevel('off', ROBIN);
    const third = f.make();
    expect(third.current).toBe('off');
    expect(third.holding()).toBeUndefined();
    expect(third.status().restored).toBeUndefined();
    expect(third.status().log.map((c) => c.to)).toEqual(['drain', 'off']);
  });

  it('a state file that cannot be read opens holding new work and says so, keeping the record the last good write left', async () => {
    const f = fixture();
    await f.pause.setLevel('hold', ROBIN);
    await f.pause.setLevel('off', ROBIN);
    const file = path.join(f.dataDir, 'pause', 'state.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ version: 1, level: 'off' });
    fs.writeFileSync(file, '{ "version": 1, "level": "ho');
    const again = f.make();
    expect(again.current).toBe('hold');
    expect(again.status()).toMatchObject({ level: 'hold', restored: true, by: 'Lattice Aspect (the saved pause state could not be read, so it opened holding new work)' });
    expect(again.status().log.map((c) => c.to)).toEqual(['hold']);
    // a state from a build this one does not know is not trusted either
    fs.writeFileSync(file, JSON.stringify({ version: 99, level: 'off', log: [] }));
    expect(f.make().current).toBe('hold');
  });

  it('a level that cannot be saved still holds now, and says a restart would not remember it', async () => {
    const dataDir = tmpDir('aos-pause-');
    // a file where the pause folder should be: nothing can be written under it
    fs.writeFileSync(path.join(dataDir, 'pause'), 'not a folder');
    const f = fixture({ dataDir });
    await f.pause.setLevel('hold', ROBIN);
    expect(f.pause.holding()).toBeDefined();
    expect(f.pause.status().notSaved).toMatch(/could not be saved .+ a restart would not remember it/);
  });
});

describe('what the control itself lists', () => {
  it('work a route runs itself is listed while it runs, with no stop of its own', async () => {
    const f = fixture();
    const done = f.pause.track({ title: 'Code map of Lattice Aspect (Graphify)', startedBy: 'You', detail: 'A local build with no model calls.' });
    expect(f.pause.status().work).toEqual([expect.objectContaining({ id: 'job:j1', kind: 'job', state: 'running', title: 'Code map of Lattice Aspect (Graphify)', startedBy: 'You' })]);
    await f.pause.setLevel('cancel', ROBIN);
    expect(f.byId(f.pause, 'job:j1')).toMatchObject({ state: 'running', detail: 'It has no cooperative stop. A local build with no model calls.', force: { ok: false, why: 'Lattice Aspect can’t stop it. It ends when its time limit runs out' } });
    done();
    expect(f.byId(f.pause, 'job:j1')).toMatchObject({ state: 'stopped', outcome: 'finished' });
  });

  it('a service whose work cannot be read is named, and the others are still listed', async () => {
    const f = fixture(), broken: PauseSource = { name: 'broken', work: () => { throw new Error('its store is closed'); } };
    f.source.items = [turn('a')];
    f.pause.attach([broken, f.source]);
    expect(f.pause.status()).toMatchObject({ unread: ['broken: its store is closed'], counts: { running: 1 } });
  });
});

describe('the hold on heavy jobs (the lease folder of upgrade plan 1.1)', () => {
  const fast = (dir: string) => ({ dir, pollMs: 20, heartbeatMs: 50, staleAfterMs: 1000, command: 'a test', cwd: repo, env: {} });
  const leased = (dir: string) => { const control = new PauseControl(tmpDir('aos-pause-'), { leases: leaseHold(repo, dir) }); control.attach([]); return control; };

  it('while paused no lease is granted and a waiting job keeps its place; on release it is let in', async () => {
    const dir = tmpDir('aos-pause-leases-'), control = leased(dir);
    expect(leaseStatus({ dir }).hold).toBeUndefined();
    await control.setLevel('hold', ROBIN);
    await waitFor(() => leaseStatus({ dir }).hold);
    expect(leaseStatus({ dir }).hold).toMatchObject({ by: ROBIN, level: 'hold', pid: process.pid, state: 'in force' });
    expect(control.status().leases).toEqual({ held: true, running: 0, waiting: 0 });
    const refused = await acquire({ ...fast(dir), class: 'light', label: 'a quick check', waitMs: 150 }).catch((e: unknown) => e) as { code?: string; message: string; hold?: unknown };
    expect(refused.code).toBe('TIMEOUT');
    expect(refused.message).toMatch(/Heavy jobs are held by a pause of Lattice Aspect \(hold, set by Robin \(in Lattice Aspect on this PC\).+\): none starts until it is released\./);
    expect(refused.hold).toMatchObject({ state: 'in force' });
    const told: string[] = [];
    const waiting = acquire({ ...fast(dir), class: 'exclusive', label: 'a full suite', waitMs: 20_000, onWait: (w: { text: string }) => told.push(w.text) });
    await waitFor(() => told.length > 0);
    expect(told[0]).toMatch(/^Heavy jobs are held by a pause of Lattice Aspect/);
    expect(leaseStatus({ dir }).waiters).toHaveLength(1);
    await control.setLevel('off', ROBIN);
    const lease = await waiting;
    expect(lease.inherited).toBe(false);
    expect(lease.release()).toBe(true);
    expect(leaseStatus({ dir }).hold).toBeUndefined();
    expect(control.status().leases).toBeUndefined();
    const events = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).event as string);
    expect(events).toEqual(expect.arrayContaining(['hold-set', 'hold-released', 'granted']));
  });

  it('a job that already holds a lease runs on, and the service stopping lets go of the hold while the level stays', async () => {
    const dir = tmpDir('aos-pause-leases-'), dataDir = tmpDir('aos-pause-');
    const running = await acquire({ ...fast(dir), class: 'light', label: 'a check that runs', waitMs: 0 });
    const control = new PauseControl(dataDir, { leases: leaseHold(repo, dir) }); control.attach([]);
    await control.setLevel('drain', ROBIN);
    await waitFor(() => control.status().leases);
    // the job that runs is counted, as System's Heavy jobs lists it
    expect(control.status().leases).toEqual({ held: true, running: 1, waiting: 0 });
    expect(running.lost).toBe(false);
    expect(leaseStatus({ dir }).leases).toHaveLength(1);
    expect(running.release()).toBe(true);
    await control.stop();
    expect(leaseStatus({ dir }).hold).toBeUndefined();
    // the level is on disk: the next start is paused, and holds the folder again
    const again = new PauseControl(dataDir, { leases: leaseHold(repo, dir) });
    expect(again.current).toBe('drain');
    await waitFor(() => leaseStatus({ dir }).hold);
    expect(leaseStatus({ dir }).hold).toMatchObject({ level: 'drain', state: 'in force' });
    await again.setLevel('off', ROBIN);
    await waitFor(() => !leaseStatus({ dir }).hold);
  });

  it('a hold whose service is gone, or silent for a minute, lapses by itself and the next job clears it', async () => {
    const dir = tmpDir('aos-pause-leases-'), since = new Date().toISOString();
    // no process has this id (Windows ids are far smaller): a service that crashed while paused
    setHold({ dir, by: ROBIN, level: 'hold', since, pid: 0x7ffffffc });
    expect(leaseStatus({ dir }).hold).toMatchObject({ state: 'lapsed', note: expect.stringContaining('is gone') });
    const first = await acquire({ ...fast(dir), class: 'light', label: 'after a crash', waitMs: 0 });
    expect(first.release()).toBe(true);
    expect(leaseStatus({ dir }).hold).toBeUndefined();
    // this process is there, but the hold has not been beaten for two minutes
    setHold({ dir, by: ROBIN, level: 'cancel', since });
    expect(leaseStatus({ dir }).hold).toMatchObject({ state: 'in force', level: 'cancel' });
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(path.join(dir, 'hold.json'), old, old);
    expect(leaseStatus({ dir }).hold).toMatchObject({ state: 'lapsed', note: expect.stringContaining('has not beaten') });
    const second = await acquire({ ...fast(dir), class: 'light', label: 'after a silence', waitMs: 0 });
    expect(second.release()).toBe(true);
    const events = fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).event as string);
    expect(events.filter((e) => e === 'hold-lapsed')).toHaveLength(2);
    // nothing of its own is left to clear
    expect(clearHold({ dir })).toBe(false);
  });

  it('the same hold set again is its heartbeat, and a hold another process set is not removed by this one', async () => {
    const dir = tmpDir('aos-pause-leases-'), since = new Date().toISOString();
    setHold({ dir, by: ROBIN, level: 'hold', since });
    const old = new Date(Date.now() - 30_000);
    fs.utimesSync(path.join(dir, 'hold.json'), old, old);
    const before = leaseStatus({ dir }).hold.heartbeatAt as string;
    setHold({ dir, by: ROBIN, level: 'hold', since });
    expect(Date.parse(leaseStatus({ dir }).hold.heartbeatAt)).toBeGreaterThan(Date.parse(before));
    expect(clearHold({ dir, pid: process.ppid })).toBe(false);
    expect(leaseStatus({ dir }).hold).toMatchObject({ state: 'in force' });
    expect(clearHold({ dir })).toBe(true);
  });

  it('node scripts/job.mjs says a pause holds the leases, and release --stale clears only a hold nobody holds', async () => {
    const dir = tmpDir('aos-pause-leases-'), since = new Date().toISOString();
    const env: Record<string, string | undefined> = { ...process.env, AOS_LEASES_DIR: dir };
    delete env.AOS_JOB_LEASE;
    // one short process, read only, ended after 20 s whatever it does
    const cli = (...args: string[]) => spawnSync(process.execPath, [path.join(repo, 'scripts', 'job.mjs'), ...args], { cwd: repo, env, encoding: 'utf8', timeout: 20_000, windowsHide: true });
    setHold({ dir, by: ROBIN, level: 'drain', since });
    const shown = cli('status');
    expect(shown.status).toBe(0);
    expect(shown.stdout).toContain('Held by a pause of Lattice Aspect (drain, set by Robin (in Lattice Aspect on this PC)');
    expect(shown.stdout).toContain('no lease is granted until it is released in Lattice Aspect. Jobs that hold a lease run on.');
    // a hold its service still beats on is left alone and named
    const kept = await releaseStale({ dir });
    expect(kept.hold).toMatchObject({ state: 'in force', cleared: false, level: 'drain' });
    expect(describeHold(kept.hold).startsWith('a pause of Lattice Aspect (drain, set by Robin (in Lattice Aspect on this PC)')).toBe(true);
    expect(leaseStatus({ dir }).hold).toMatchObject({ state: 'in force' });
    expect(clearHold({ dir })).toBe(true);
    // one whose service is gone is cleared, and said
    setHold({ dir, by: ROBIN, level: 'hold', since, pid: 0x7ffffffc });
    expect(cli('status').stdout).toContain("A pause's hold is left over (the service that set it (PID 2147483644) is gone)");
    const cleared = await releaseStale({ dir });
    expect(cleared.hold).toMatchObject({ state: 'lapsed', cleared: true });
    expect(leaseStatus({ dir }).hold).toBeUndefined();
  });

  it('a copy of the app without the lease module holds nothing and says why', async () => {
    const control = new PauseControl(tmpDir('aos-pause-'), { leases: leaseHold(tmpDir('aos-no-scripts-')) }); control.attach([]);
    await control.setLevel('hold', ROBIN);
    await waitFor(() => control.status().leases);
    expect(control.status().leases).toEqual({ held: false, reason: 'This copy of Lattice Aspect has no scripts/job-lease.mjs, so heavy jobs on this PC are not held.' });
    expect(control.holding()).toBeDefined();
  });

  it('only the service on its own data folder, or one given a lease folder of its own, may hold the PC\'s jobs', () => {
    const appRoot = path.join(tmpDir('aos-app-'), 'Agentic-OS');
    expect(mayHoldLeases({ appRoot, dataDir: path.join(appRoot, 'data') }, {})).toBe(true);
    expect(mayHoldLeases({ appRoot, dataDir: path.join(appRoot, 'DATA') + path.sep }, {})).toBe(true);
    // a stand-in on another data folder shares the real lease folder with everything else on the PC
    expect(mayHoldLeases({ appRoot, dataDir: path.join(appRoot, 'qa', 'data-fake') }, {})).toBe(false);
    expect(mayHoldLeases({ appRoot, dataDir: path.join(appRoot, 'qa', 'data-fake') }, { AOS_LEASES_DIR: 'C:\\Temp\\leases' })).toBe(true);
  });
});
