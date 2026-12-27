import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN PAUSE FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService } from '../orchestration/rooms.js';
import { PauseControl } from '../pause/control.js';
import { observedSessions, pauseSources, RUN_PAUSED_BY_PAUSE } from '../pause/sources.js';
import { HermesPlanner, type HermesClient, type HermesEvent } from '../voice/hermes.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, OwnedProcessIdentity, RuntimeTree } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';

/**
 * Pause everything (upgrade plan 1.2, 2026-11-10) across the services that start work, on stand-ins only: a scripted
 * runtime in place of every provider, disposable apps, and no process of any kind. Host process access and termination
 * by PID are replaced with functions that throw, so a test that reached either would fail.
 */
const ROBIN = 'Robin (in Lattice Aspect on this PC)';
const identity: OwnedProcessIdentity = { pid: 700901, createdAt: '133700000000000901', executable: 'C:\\synthetic\\runtime.exe' };
const pauseFor = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stand-in runtime: records what it was sent, holds its turn until released, and counts every way it was asked to stop. */
class StandIn implements RuntimeAdapter {
  id = 'pause-stand-in'; received: RuntimeSpec[] = []; replies: string[] = []; hold = false; job: 'attached' | 'unavailable' = 'attached'; ignoresInterrupt = false; interrupts = 0; endCalls = 0;
  /** How many of the interrupts were asked the cooperative way; and false for a runtime with no interrupt of its own. */
  cooperativeAsks = 0; cooperativeStop = true;
  private held: Array<() => void> = [];
  constructor(readonly provider: Backend) {}
  release() { this.hold = false; for (const run of this.held.splice(0)) run(); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void, result: Awaited<RuntimeHandle['done']> | undefined, forced = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = value => { if (result) return; result = value; r(value); }; }), exited = new Promise<void>(r => { exit = r; });
    let tree: RuntimeTree = { job: this.job };
    const leave = () => { tree = { job: this.job, ...(this.job === 'attached' ? { atExit: { live: 0, at: new Date().toISOString() } } : {}) }; exit(); };
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); the reply
    // waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); leave(); }, () => { sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    const run = () => void submitted.then((ok) => { if (!ok || result) return; sink.event({ kind: 'text', text: this.replies.shift() ?? `${this.provider} reply`, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); leave(); });
    if (this.hold) this.held.push(run); else setTimeout(run, 5);
    return {
      generation: spec.generation!, done, exited, tree: () => tree, cleanupCause: () => (forced ? 'forced' : 'cooperative'),
      ...(this.cooperativeStop ? {} : { cooperativeStop: false }),
      close: async () => { finish({ state: 'unknown' }); leave(); },
      // as Nebula and Cursor do: with no interrupt of its own, a Stop ends the process and a cooperative request is refused
      interrupt: async (opts) => {
        if (!this.cooperativeStop) { if (opts?.cooperative) throw Object.assign(new Error('This stand-in cannot be interrupted mid-step.'), { code: 'UNSUPPORTED' }); this.endCalls++; forced = true; finish({ state: 'interrupted' }); leave(); return 'its process was ended'; }
        this.interrupts++; if (opts?.cooperative) this.cooperativeAsks++;
        if (!this.ignoresInterrupt) { finish({ state: 'interrupted' }); leave(); }
        return 'stand-in interrupt receipt';
      },
      endOwned: async () => { this.endCalls++; forced = true; finish({ state: 'interrupted', error: 'Ended by force.' }); leave(); },
    };
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** A disposable app whose managed sessions, conversations and runner all read one pause, which gives a piece 600 ms to stop. */
function fixture() {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'pause-project', name: 'Pause project', rootPath: cwd, archived: false } as never);
  const claude = new StandIn('claude'), codex = new StandIn('codex');
  const pause = new PauseControl(path.join(h.root, 'pause-data'), { forceGraceMs: 600, observed: () => observedSessions(h.ctx.agents) });
  h.ctx.providers.runner.pause = pause;
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude, codex }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector, forcedEndGraceMs: 200, pause });
  h.ctx.agents.managed = managed;
  const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500, pause });
  rooms.start();
  pause.attach(pauseSources({ runner: h.ctx.providers.runner, agents: h.ctx.agents, rooms: () => rooms, orchestration: h.ctx.orchestration, projects: h.ctx.projects, hermes: h.ctx.voice.hermesPlanner }));
  // the stand-ins are let go first, so nothing waits on a turn that will never end
  cleanup.push(async () => { claude.ignoresInterrupt = codex.ignoresInterrupt = false; claude.release(); codex.release(); await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const make = (provider: Backend, title: string) => managed.create({ provider, title, projectId: 'pause-project', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
  const piece = (id: string) => pause.status().work.find((w) => w.id === id);
  return { h, pause, managed, rooms, claude, codex, make, piece };
}

describe('hold', () => {
  it('no new turn starts, the turn in flight finishes, and what was held is still there and goes out at the release', async () => {
    const f = fixture(), a = f.make('codex', 'Builder'), b = f.make('claude', 'Reviewer');
    f.codex.hold = true;
    await f.managed.send(a.id, { idempotencyKey: randomUUID(), text: 'in flight before the pause' });
    await waitFor(() => f.managed.get(a.id).execution === 'running');
    await f.pause.setLevel('hold', ROBIN);

    // a new send to an idle agent is accepted and kept, not started, and says what holds it
    const held = await f.managed.send(b.id, { idempotencyKey: randomUUID(), text: 'sent while paused' });
    expect(held).toMatchObject({ delivery: 'pending', failureCode: 'PAUSED', error: expect.stringMatching(/^Lattice Aspect is paused \(holding new work\) since .+, by Robin .+ This message is kept and is sent when the pause is released\.$/) });
    // a send behind the running turn queues as ever
    const queued = await f.managed.send(a.id, { idempotencyKey: randomUUID(), text: 'queued behind the turn' });
    expect(queued.delivery).toBe('pending');
    expect(f.claude.received).toHaveLength(0);
    expect(f.pause.status().counts).toMatchObject({ running: 1, held: 2, stopped: 0 });
    expect(f.piece(`managed:${held.id}`)).toMatchObject({ kind: 'queued-message', state: 'held', title: 'Reviewer', startedBy: 'You', detail: 'Held by the pause; it goes out when the pause is released.' });
    expect(f.pause.status().work.find((w) => w.state === 'running')).toMatchObject({ kind: 'managed-turn', title: 'Builder', startedBy: 'You' });

    // the turn in flight finishes by itself; the message queued behind it does not start
    f.codex.release();
    await waitFor(() => f.managed.get(a.id).execution === 'finished');
    await pauseFor(300);
    expect(f.codex.received).toHaveLength(1);
    expect(f.claude.received).toHaveLength(0);
    expect(f.codex.interrupts + f.claude.interrupts).toBe(0);
    expect(f.managed.snapshot(a.id).actions.find((x) => x.id === queued.id)).toMatchObject({ delivery: 'pending', failureCode: 'PAUSED' });
    await waitFor(() => f.pause.status().counts.running === 0);
    expect(f.pause.status().counts).toMatchObject({ running: 0, held: 2, stopped: 1 });

    // released: both go out, each once, with the words that were sent
    await f.pause.setLevel('off', ROBIN);
    await waitFor(() => f.codex.received.length === 2 && f.claude.received.length === 1);
    expect(f.claude.received[0]!.text).toContain('sent while paused');
    expect(f.codex.received[1]!.text).toContain('queued behind the turn');
    await waitFor(() => f.managed.get(a.id).execution === 'finished' && f.managed.get(b.id).execution === 'finished');
    const sent = f.managed.snapshot(b.id).actions.find((x) => x.id === held.id)!;
    expect(sent.delivery).toBe('acknowledged');
    expect(sent.failureCode).toBeUndefined();
    await pauseFor(200);
    expect(f.codex.received).toHaveLength(2);
    expect(f.claude.received).toHaveLength(1);
  }, 30000);

  it('a Team Run hands out nothing and a conversation delivery waits, each saying what holds it; the release delivers both', async () => {
    const f = fixture(), a = f.make('codex', 'Builder'), b = f.make('claude', 'Reviewer');
    const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Builders', objective: 'Ship it.', participants: [{ sessionId: a.id, handle: 'builder' }, { sessionId: b.id, handle: 'reviewer' }] });
    const teamId = team.team.id, room = team.team.conversations[0]!;
    const first = f.rooms.teams.createTask(teamId, { key: randomUUID(), title: 'First', owner: 'builder' });
    // the second task is ready only once the first is done, so a run hands it out after the first one's turn
    f.rooms.teams.createTask(teamId, { key: randomUUID(), title: 'Second', owner: 'builder', dependsOn: [first.id] });
    f.codex.hold = true;
    // the builder reports the first task done, as a teammate does: in the actions block of its reply
    f.codex.replies.push(['First is built.', '```agentic-os-actions', '[{"action":"complete","task":"T1","summary":"First is built."}]', '```'].join('\n'));
    f.rooms.teams.startRun(teamId, { key: randomUUID() });
    await waitFor(() => f.codex.received.length === 1); // the first task is handed out and in flight
    expect(f.rooms.teams.snapshot(teamId).tasks.find((t) => t.number === 2)?.status).toBe('todo');
    await f.pause.setLevel('hold', ROBIN);

    // the owner's own message during the pause is kept as a delivery that waits
    f.rooms.send(room, { idempotencyKey: randomUUID(), text: '@reviewer please look at this' });
    // the first task's turn finishes; a run that was not paused would hand out the second now
    f.codex.release();
    await waitFor(() => !f.rooms.snapshot(room).deliveries.some((d) => d.state === 'sending'));
    await pauseFor(1700); // more than two passes of the engine
    expect(f.codex.received).toHaveLength(1);
    expect(f.claude.received).toHaveLength(0);
    const snap = f.rooms.teams.snapshot(teamId);
    expect(snap.team.run?.state).toBe('running');
    // the first task is done, so the second is ready: only the pause keeps the run from handing it out
    expect(snap.tasks.find((t) => t.number === 1)?.status).toBe('done');
    expect(snap.tasks.find((t) => t.number === 2)?.status).toBe('todo');
    const waiting = f.rooms.snapshot(room).deliveries.filter((d) => d.state === 'queued');
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ waitKind: 'paused', waiting: expect.stringMatching(/^Lattice Aspect is paused \(holding new work\) .+ This is delivered when the pause is released\.$/) });
    const s = f.pause.status();
    expect(s.work.find((w) => w.kind === 'team-run')).toMatchObject({ state: 'held', title: 'Team Run of Builders', startedBy: 'You', detail: 'It hands out nothing while the pause holds, and carries on when the pause is released.' });
    expect(s.work.find((w) => w.kind === 'room-delivery')).toMatchObject({ state: 'held', title: expect.stringContaining(' in Builders'), startedBy: 'You (a message in team "Builders")' });

    // released: the second task is handed out and the message is delivered
    await f.pause.setLevel('off', ROBIN);
    await waitFor(() => f.codex.received.length === 2 && f.claude.received.length >= 1);
    expect(f.claude.received.some((spec) => spec.text.includes('please look at this'))).toBe(true);
    expect(f.rooms.teams.snapshot(teamId).tasks.find((t) => t.number === 2)?.status).not.toBe('todo');
  }, 30000);

  it('the Orchestrator of a team may read and plan, and is refused anything that starts work, with nothing recorded under that call', async () => {
    const f = fixture(), a = f.make('codex', 'Builder');
    const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Led team', objective: 'Ship it.', participants: [{ sessionId: a.id, handle: 'builder' }] });
    const teamId = team.team.id;
    f.rooms.teams.setExternalOrchestrator(teamId, { key: randomUUID(), agent: 'aura' });
    await f.pause.setLevel('hold', ROBIN);
    // reading the board stays open
    expect((await f.rooms.teams.externalAnswer('aura', teamId, 'team_status', {}, 'pause-status-0001')).text.length).toBeGreaterThan(0);
    const refused = await f.rooms.teams.externalAnswer('aura', teamId, 'message_agent', { agent: 'builder', text: 'Start now.' }, 'pause-message-0001').catch((e: Error & { code?: string }) => e);
    expect(refused).toMatchObject({ code: 'PAUSED', message: expect.stringMatching(/^Lattice Aspect is paused .+ Nothing was started; do this again once the owner has released the pause\.$/) });
    expect(f.codex.received).toHaveLength(0);
    // the same call made again after the release is a new call, not a replay of the pause's refusal
    await f.pause.setLevel('off', ROBIN);
    const after = await f.rooms.teams.externalAnswer('aura', teamId, 'message_agent', { agent: 'builder', text: 'Start now.' }, 'pause-message-0001').catch((e: Error & { code?: string; replayed?: boolean }) => e);
    expect((after as { replayed?: boolean }).replayed).toBeFalsy();
    expect(String((after as { message?: string; text?: string }).message ?? (after as { text?: string }).text)).not.toMatch(/Lattice Aspect is paused/);
  }, 30000);
});

describe('drain', () => {
  it('waits for the turn in flight, asks nothing of it, and says when the last piece ended', async () => {
    const f = fixture(), a = f.make('codex', 'Builder');
    f.codex.hold = true;
    await f.managed.send(a.id, { idempotencyKey: randomUUID(), text: 'long work' });
    await waitFor(() => f.managed.get(a.id).execution === 'running');
    const s = await f.pause.setLevel('drain', ROBIN);
    expect(s).toMatchObject({ level: 'drain', counts: { draining: 1, stopped: 0 } });
    expect(s.drained).toBeUndefined();
    await pauseFor(300);
    expect(f.pause.status().drained).toBeUndefined();
    f.codex.release();
    const done = await waitFor(() => (f.pause.status().drained ? f.pause.status() : undefined));
    expect(done.drained).toMatchObject({ last: 'Builder', at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(done.work.find((w) => w.state === 'stopped')).toMatchObject({ title: 'Builder', outcome: 'finished', endedAt: done.drained!.at });
    expect(f.codex.interrupts).toBe(0);
    expect(f.codex.endCalls).toBe(0);
  }, 30000);
});

describe('cancel', () => {
  it('asks a turn in flight to stop the cooperative way, once, ends nothing by force, and nothing that was cancelled restarts at the release', async () => {
    const f = fixture(), a = f.make('codex', 'Builder');
    f.codex.hold = true;
    await f.managed.send(a.id, { idempotencyKey: randomUUID(), text: 'long work' });
    await waitFor(() => f.managed.get(a.id).execution === 'running');
    const queued = await f.managed.send(a.id, { idempotencyKey: randomUUID(), text: 'queued behind it' });
    const s = await f.pause.setLevel('cancel', ROBIN);
    expect([f.codex.interrupts, f.codex.cooperativeAsks]).toEqual([1, 1]);
    expect(s.log.at(-1)).toMatchObject({ from: 'off', to: 'cancel', note: expect.stringMatching(/^Asked to stop: Builder\./) });
    await waitFor(() => f.managed.get(a.id).execution === 'interrupted');
    // well past this fixture's 200 ms grace: a cooperative request starts no forced end, and looking again asks nothing twice
    f.pause.tick(); await pauseFor(500); f.pause.tick();
    expect(f.codex.interrupts).toBe(1);
    expect(f.codex.endCalls).toBe(0);
    expect(f.pause.status().work.find((w) => w.state === 'stopped')).toMatchObject({ title: 'Builder', outcome: 'was interrupted' });
    // the message queued behind the interrupted turn was cancelled with it, its text kept
    expect(f.managed.snapshot(a.id).actions.find((x) => x.id === queued.id)).toMatchObject({ delivery: 'cancelled', text: 'queued behind it' });
    await f.pause.setLevel('off', ROBIN);
    await pauseFor(300);
    expect(f.codex.received).toHaveLength(1);
    expect(f.managed.get(a.id).execution).toBe('interrupted');
  }, 30000);

  it('a turn that ignores the request stays in flight as asked-to-stop, and a later Stop still escalates as it always did', async () => {
    const f = fixture(), a = f.make('codex', 'Stubborn');
    f.codex.hold = true; f.codex.ignoresInterrupt = true;
    await f.managed.send(a.id, { idempotencyKey: randomUUID(), text: 'long work' });
    await waitFor(() => f.managed.get(a.id).execution === 'running');
    await f.pause.setLevel('cancel', ROBIN);
    await pauseFor(500); // past the managed service's own 200 ms grace
    expect(f.codex.interrupts).toBe(1);
    expect(f.codex.endCalls).toBe(0);
    expect(f.pause.status().work.find((w) => w.title === 'Stubborn')).toMatchObject({ state: 'cancelling' });
    // the owner's own Stop of the same turn: the forced end after its grace period, as before this package
    await f.managed.interrupt(a.id);
    await waitFor(() => f.codex.endCalls === 1);
    await waitFor(() => f.managed.custody.get(a.id)?.state === 'released');
    expect(f.managed.custody.get(a.id)?.detail).toMatch(/^Force-stopped \(Stop\)/);
  }, 30000);

  it('a runtime with no interrupt of its own (Nebula, Cursor) is asked nothing: its process is left running until a forced end is confirmed', async () => {
    const f = fixture(), a = f.make('codex', 'No interrupt');
    f.codex.hold = true; f.codex.cooperativeStop = false;
    const sent = await f.managed.send(a.id, { idempotencyKey: randomUUID(), text: 'long work' });
    await waitFor(() => f.managed.get(a.id).execution === 'running');
    const id = `managed:${sent.id}`;
    const s = await f.pause.setLevel('cancel', ROBIN);
    expect([f.codex.interrupts, f.codex.endCalls]).toEqual([0, 0]);
    expect(s.log.at(-1)?.note).toBe('Nothing in flight could be asked to stop. No cooperative stop: No interrupt.');
    // it has no time to stop to wait for: the forced end is on offer at once, and is still only an offer
    expect(f.piece(id)).toMatchObject({ state: 'running', detail: 'It has no cooperative stop. Its runtime cannot be interrupted mid-step: stopping it ends its process.', force: { ok: true, ends: expect.stringContaining('its runtime (PID 700901 runtime.exe)') } });
    // the service itself refuses to pass a cooperative request to such a runtime, before anything changes
    await expect(f.managed.interrupt(a.id, 'a test', { cooperative: true })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    f.pause.tick(); await pauseFor(300);
    expect(f.managed.get(a.id).execution).toBe('running');
    expect([f.codex.interrupts, f.codex.endCalls]).toEqual([0, 0]);
    const done = await f.pause.force([id], ROBIN);
    expect(done.ended.map((e) => e.id)).toEqual([id]);
    expect(f.codex.endCalls).toBe(1);
    await waitFor(() => f.managed.custody.get(a.id)?.state === 'released');
  }, 30000);

  it('pauses a running Team Run as the owner\'s own pause, so the run does not carry on by itself at the release', async () => {
    const f = fixture(), a = f.make('codex', 'Builder');
    const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Builders', objective: 'Ship it.', participants: [{ sessionId: a.id, handle: 'builder' }] });
    const teamId = team.team.id;
    f.rooms.teams.createTask(teamId, { key: randomUUID(), title: 'First', owner: 'builder' });
    f.codex.hold = true;
    f.rooms.teams.startRun(teamId, { key: randomUUID() });
    await waitFor(() => f.codex.received.length === 1);
    await f.pause.setLevel('cancel', ROBIN);
    expect(f.rooms.teams.snapshot(teamId).team.run).toMatchObject({ state: 'paused', reason: RUN_PAUSED_BY_PAUSE });
    expect(f.codex.interrupts).toBe(1);
    await f.pause.setLevel('off', ROBIN);
    await pauseFor(900);
    expect(f.rooms.teams.snapshot(teamId).team.run?.state).toBe('paused');
    expect(f.codex.received).toHaveLength(1);
  }, 30000);
});

describe('force', () => {
  it('ends only the owned stand-in that did not stop, once it was confirmed by name; an unowned one and an observed session are refused', async () => {
    const f = fixture(), a = f.make('codex', 'Owned'), b = f.make('claude', 'Unowned');
    const watched = { key: 'claude:11111111-1111-4111-8111-111111111111', provider: 'claude', sessionId: '11111111-1111-4111-8111-111111111111', title: 'A session in a terminal', state: 'working', origin: 'claude-cli', lastActivityAt: new Date().toISOString() };
    Object.assign(f.h.ctx.agents, { knownAgents: () => ({ at: Date.now(), agents: [watched] }) });
    f.codex.hold = f.claude.hold = true; f.codex.ignoresInterrupt = f.claude.ignoresInterrupt = true; f.claude.job = 'unavailable';
    const sa = await f.managed.send(a.id, { idempotencyKey: randomUUID(), text: 'owned work' }), sb = await f.managed.send(b.id, { idempotencyKey: randomUUID(), text: 'unowned work' });
    await waitFor(() => f.managed.get(a.id).execution === 'running' && f.managed.get(b.id).execution === 'running');
    const ida = `managed:${sa.id}`, idb = `managed:${sb.id}`;

    // a forced end is not on offer below the cancel level
    await f.pause.setLevel('hold', ROBIN);
    await expect(f.pause.force([ida], ROBIN)).rejects.toMatchObject({ code: 'CONFLICT' });
    await f.pause.setLevel('cancel', ROBIN);
    expect([f.codex.interrupts, f.claude.interrupts]).toEqual([1, 1]);
    // just asked: not yet
    expect(f.piece(ida)?.force).toMatchObject({ ok: false, why: expect.stringContaining('to stop by itself') });
    await pauseFor(750);
    expect(f.piece(ida)).toMatchObject({ state: 'cancelling', force: { ok: true, ends: 'its runtime (PID 700901 runtime.exe) and everything that runtime started, as one Windows job of its own' } });
    expect(f.piece(idb)).toMatchObject({ state: 'cancelling', force: { ok: false, why: 'the app can’t confirm it’s the program it started (Windows couldn’t group its programs together)' } });
    expect(f.pause.status().observed.sessions).toEqual([{ key: watched.key, title: 'A session in a terminal', runtime: 'Claude', state: 'Working', where: 'a terminal' }]);
    expect([f.codex.endCalls, f.claude.endCalls]).toEqual([0, 0]);

    const done = await f.pause.force([ida, idb, watched.key], ROBIN);
    expect(done.ended).toEqual([{ id: ida, title: 'Owned', ends: 'its runtime (PID 700901 runtime.exe) and everything that runtime started, as one Windows job of its own' }]);
    expect(done.refused).toEqual([
      { id: idb, title: 'Unowned', why: 'the app can’t confirm it’s the program it started (Windows couldn’t group its programs together)' },
      { id: watched.key, title: 'A session in a terminal', why: 'Lattice Aspect did not start it, so it is not ours to stop' },
    ]);
    expect([f.codex.endCalls, f.claude.endCalls]).toEqual([1, 0]);
    expect(done.status.level).toBe('force');
    // custody says it was a forced end the owner confirmed by name, on verified ownership
    await waitFor(() => f.managed.custody.get(a.id)?.state === 'released');
    expect(f.managed.custody.get(a.id)).toMatchObject({ cleanupCause: 'forced', turn: { state: 'interrupted' } });
    expect(f.managed.custody.get(a.id)?.detail).toMatch(/^Force-stopped \(Pause everything, force \(Robin \(in Lattice Aspect on this PC\)\)\): you confirmed it by name/);
    // the unowned one was not ended and still runs; naming it again by the service's own check ends nothing either
    expect(f.managed.get(b.id).execution).toBe('interrupt-requested');
    expect(await f.managed.forceEnd(b.id, 'a test')).toEqual({ ended: false, why: 'the app couldn’t confirm it’s the program it started (Windows couldn’t group its programs together)' });
    expect(f.claude.endCalls).toBe(0);
    expect(f.pause.status().log.at(-1)).toMatchObject({ from: 'cancel', to: 'force', by: ROBIN, note: expect.stringMatching(/^Ended by force: Owned .+ Refused: Unowned .+A session in a terminal \(Lattice Aspect did not start it, so it is not ours to stop\)\.$/) });
  }, 30000);

  it('a one-shot CLI turn has no cooperative stop and is ended only by a confirmed force, through the handle the runner kept; a turn in Codex\'s daemon is asked through Codex and never forced', async () => {
    const stopped: string[] = [], interrupted: string[] = [];
    const turn = (id: string, extra: Record<string, unknown> = {}) => ({ id, provider: 'claude', kind: 'continue', message: 'Fix the bug\nand more', startedAt: new Date().toISOString(), state: 'running', cwd: 'C:\\synthetic', permission: 'read-only', pid: 4242, sessionId: 'aaaaaaaa-0000-4000-8000-000000000000', ...extra });
    const runner = {
      inFlight: () => [{ turn: turn('t1'), cooperative: false, stopping: false }, { turn: turn('t2', { provider: 'codex', pid: undefined }), cooperative: true, stopping: interrupted.includes('t2') }],
      interrupt: (id: string) => { if (id !== 't2') return undefined; interrupted.push(id); return {}; },
      stop: (id: string) => { stopped.push(id); return {}; }, get: () => undefined, reopen: () => undefined,
    };
    const control = new PauseControl(tmpDir('aos-pause-'), { forceGraceMs: 0 });
    control.attach(pauseSources({ runner, agents: { knownAgents: () => ({ at: 0, agents: [] }), managed: undefined }, orchestration: { work: () => [] } } as never));
    await control.setLevel('cancel', ROBIN);
    expect(interrupted).toEqual(['t2']);
    expect(stopped).toEqual([]);
    const s = control.status();
    expect(s.work.find((w) => w.id === 'turn:t1')).toMatchObject({ kind: 'turn', title: 'Claude session aaaaaaaa: Fix the bug', state: 'running', detail: 'It has no cooperative stop. It runs as a one-shot CLI process, and stopping it ends that process.', force: { ok: true, ends: 'its CLI process (PID 4242), by the handle Lattice Aspect kept when it started it; what that process started is not ended' } });
    expect(s.work.find((w) => w.id === 'turn:t2')).toMatchObject({ state: 'cancelling', force: { ok: false, why: "it runs in Codex's own daemon, which Lattice Aspect does not own" } });
    const done = await control.force(['turn:t1', 'turn:t2'], ROBIN);
    expect(stopped).toEqual(['t1']);
    expect(done.ended.map((e) => e.id)).toEqual(['turn:t1']);
    expect(done.refused).toEqual([{ id: 'turn:t2', title: expect.stringContaining('Fix the bug'), why: "it runs in Codex's own daemon, which Lattice Aspect does not own" }]);
  });
});

describe('the runner\'s own turns', () => {
  it('an interactive send is refused with the reason, a waiter keeps its place, and both pools admit again at the release', async () => {
    const f = fixture(), runner = f.h.ctx.providers.runner;
    await f.pause.setLevel('hold', ROBIN);
    expect(() => runner.start({ provider: 'claude', kind: 'continue', cwd: f.h.root, message: 'not while paused', targetSessionId: '11111111-1111-4111-8111-111111111111', permission: 'read-only' } as never)).toThrowError(/^Lattice Aspect is paused \(holding new work\) .+ Nothing was sent\.$/);
    expect(() => runner.reserveManaged({ id: 'x', cwd: f.h.root, permission: 'read-only' } as never)).toThrowError(/Nothing was started\.$/);
    let granted = 0;
    const turnSlot = runner.acquireSlot({ kind: 'continue', projectId: 'p' }).then((release) => { granted++; return release; });
    const deliverySlot = runner.acquireSlot({ kind: 'queue', projectId: 'p' }).then((release) => { granted++; return release; });
    await pauseFor(100);
    expect(granted).toBe(0);
    expect(runner.owned.snapshot()).toMatchObject({ held: 0, waiting: 1 });
    expect(runner.deliveries.snapshot()).toMatchObject({ held: 0, waiting: 1 });
    await f.pause.setLevel('off', ROBIN);
    for (const release of await Promise.all([turnSlot, deliverySlot])) release();
    expect(granted).toBe(2);
  });
});

describe('voice: Hermes runs', () => {
  it('no run starts while the pause holds; the request keeps its place, starts at the release, and a cancel asks Hermes itself to stop it', async () => {
    let paused: string | undefined = 'Lattice Aspect is paused (holding new work).';
    const started: string[] = [], stops: string[] = [], said: string[] = [], ends = new Map<string, (e: HermesEvent) => void>();
    const client = {
      startRun: async () => { const runId = `run-${started.length + 1}`; started.push(runId); return { runId }; },
      events: (runId: string) => new Promise<HermesEvent>((resolve) => { ends.set(runId, resolve); }),
      approve: async () => ({}),
      stop: async (runId: string) => { stops.push(runId); ends.get(runId)?.({ event: 'run.cancelled' }); return {}; },
    } as unknown as HermesClient;
    const planner = new HermesPlanner(() => client, { paused: () => paused });
    const bg = { callId: 'call-1', active: () => true, announce: (text: string) => { said.push(text); }, ask: () => undefined };
    const answer = await planner.run({ request: 'Tidy the notes', transcript: [], ui: '', pending: [], recent: [] }, undefined, new AbortController().signal, bg);
    expect(answer.text).toBe('Lattice Aspect is paused, so Hermes has not started on that. It is number 1 in line and starts when the pause is released.');
    await pauseFor(50);
    expect(started).toEqual([]);
    expect(planner.work()).toEqual([expect.objectContaining({ state: 'waiting', what: 'Tidy the notes' })]);
    // resume while it still holds changes nothing
    planner.resume();
    await pauseFor(50);
    expect(started).toEqual([]);
    paused = undefined;
    planner.resume();
    await waitFor(() => planner.work().some((w) => w.state === 'running'));
    expect(started).toEqual(['run-1']);
    expect(said).toContain('Hermes has started on: Tidy the notes.');
    expect(await planner.stop('run-1')).toBe(true);
    expect(stops).toEqual(['run-1']);
    await waitFor(() => planner.work().length === 0);
    expect(said.at(-1)).toBe('Hermes stopped "Tidy the notes" before finishing.');
    expect(await planner.stop('run-1')).toBe(false);
  });
});
