import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// The repository look is answered at once here (as in the other files that run a runtime through the service): what this
// file checks is how a turn's runtime is started and what its record and activity say about it.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import { ManagedSessions } from '../agents/managed/service.js';
import { GrokManagedAdapter } from '../agents/managed/grok.js';
import { STARTER_BACK_LINE, STARTER_LOST_LINE } from '../agents/managed/contract.js';
import { runtimeJobs } from '../agents/managed/runtime-job.js';
import { SPAWN_FALLBACK_LINE, starterOn, starterPreferred } from '../agents/managed/runtime-starter.js';
import { permissionOptions } from '../../shared/access.js';
import { timingLine } from '../../shared/timing.js';
import { SPAWN_STARTER_DEFAULT } from '../../shared/types.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { call, testApp, tmpDir, waitFor } from './helpers.js';

/**
 * Start agents in the background, as the owner sees it (spawn package follow-up, 2026-11-13): the setting in Settings is
 * stored as chosen, on or off, and read at every start; a turn's "Start timing" line says in one word which way its runtime
 * started, and its activity says once when the starter could not be started; and when the starter stops while a turn
 * runs, that turn's activity says so before the turn ends, and the next start brings a new starter up by itself.
 * Through the managed service with the real Grok adapter and its stand-in (fixtures/fake-grok.cjs); no real CLI starts.
 */
const FAKE_GROK = path.join(__dirname, 'fixtures', 'fake-grok.cjs');
const ACTIVE = ['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested'];
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });

function app() {
  const h = testApp(); void h.ctx.rooms.stop();
  // these turns are about the starter: the owner's setting is on here, whatever the default for a first install is
  h.ctx.store.mutate((s) => { s.preferences.spawnStarter = true; });
  const root = tmpDir('aos-starter-turns-');
  const adapter = new GrokManagedAdapter({ path: process.execPath, prefixArgs: [FAKE_GROK], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, AOS_GROK_MODE: 'ok' }, path.join(root, 'home'));
  const deps = { config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: adapter, codex: adapter, grok: adapter, cursor: adapter, antigravity: adapter, local: adapter }, checkWriter: async () => undefined };
  const managed = new ManagedSessions(deps as never); h.ctx.agents.managed = managed;
  cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); });
  const net = permissionOptions('grok', 'standard').network.find((x) => x.available && x.value === 'on');
  const create = () => managed.create({ idempotencyKey: randomUUID(), provider: 'grok', title: 'Starter', config: { model: 'grok-4.6', role: 'review', policy: 'review', access: 'standard', trustRuntime: true, ...(net ? { network: 'on' } : {}) } as ManagedConfig });
  /** One turn, sent and finished, its custody released: its action. */
  const turn = async (sessionId: string, text: string) => {
    const sent = await managed.send(sessionId, { idempotencyKey: randomUUID(), text });
    return waitFor(() => { const a = managed.snapshot(sessionId).actions.find((x) => x.id === sent.id); return a?.terminalResult && managed.get(sessionId).execution === 'finished' && managed.custody.get(sessionId)?.state === 'released' ? a : undefined; }, 60_000);
  };
  const lines = (sessionId: string, actionId: string) => managed.snapshot(sessionId).events.filter((e) => e.actionId === actionId && e.kind === 'diagnostic').map((e) => e.text);
  return { ...h, managed, create, turn, lines };
}
const brokerPid = () => (runtimeJobs as unknown as { broker?: { pid?: number } }).broker?.pid;

describe('the owner\'s setting (PATCH /api/preferences spawnStarter)', () => {
  // the second review (2026-11-14): the default for an owner who has not chosen is one constant (the owner's call at the merge),
  // and his choice is stored as given, on or off, so a change of that default never changes it
  it('is the default until chosen, then stored as chosen, on or off, and read by the starter at the next start with no restart', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    expect(h.ctx.store.state.preferences).not.toHaveProperty('spawnStarter');
    expect(starterPreferred()).toBe(SPAWN_STARTER_DEFAULT);
    const off = await call(h.app, 'PATCH', '/api/preferences', { spawnStarter: false });
    expect(off.status).toBe(200);
    expect(off.json.spawnStarter).toBe(false);
    expect(starterPreferred()).toBe(false);
    const on = await call(h.app, 'PATCH', '/api/preferences', { spawnStarter: true });
    expect(on.status).toBe(200);
    expect(on.json.spawnStarter).toBe(true);
    expect(h.ctx.store.state.preferences.spawnStarter).toBe(true);
    expect(starterPreferred()).toBe(true);
    // anything but a yes or a no is refused and changes nothing
    expect((await call(h.app, 'PATCH', '/api/preferences', { spawnStarter: 'off' })).status).toBe(400);
    expect(starterPreferred()).toBe(true);
    // the environment value off: the workspace says so, for the Settings row
    expect((await call(h.app, 'GET', '/api/workspace')).json.spawnStarterForcedOff).toBe(starterOn() ? undefined : true);
  });
});

describe.runIf(process.platform === 'win32' && starterOn())('which way a turn\'s runtime started, and the starter\'s end (Grok stand-in through the service)', () => {
  it('through the starter, said in one word on its Start timing line; with the setting off the next turn starts by Node\'s spawn, the starter not asked, and says spawn; on again, the starter', async () => {
    const h = app(), s = h.create();
    const asked = vi.spyOn(runtimeJobs, 'startRuntime');
    try {
      const first = await h.turn(s.id, 'First.');
      expect(first.timing?.starter).toEqual(expect.any(Number));
      expect(first.timing).not.toHaveProperty('spawn');
      expect(asked).toHaveBeenCalledTimes(1);
      const timed = (id: string) => h.lines(s.id, id).find((t) => t.startsWith('Start timing:'));
      expect(timed(first.id)).toBe(timingLine(first.timing));
      expect(timed(first.id)).toMatch(/; runtime process: starter;/);
      expect((await call(h.app, 'PATCH', '/api/preferences', { spawnStarter: false })).status).toBe(200);
      const second = await h.turn(s.id, 'Second.');
      expect(second.timing?.spawn).toEqual(expect.any(Number));
      expect(second.timing).not.toHaveProperty('starter');
      expect(asked).toHaveBeenCalledTimes(1);
      expect(timed(second.id)).toMatch(/; runtime process: spawn;/);
      // turned off is not a failure: nothing about the starter in its activity
      expect(h.lines(s.id, second.id).filter((t) => t === SPAWN_FALLBACK_LINE || t === STARTER_LOST_LINE)).toEqual([]);
      expect((await call(h.app, 'PATCH', '/api/preferences', { spawnStarter: true })).status).toBe(200);
      const third = await h.turn(s.id, 'Third.');
      expect(third.timing?.starter).toEqual(expect.any(Number));
      expect(asked).toHaveBeenCalledTimes(2);
    } finally { asked.mockRestore(); }
  }, 180_000);

  it('a starter that cannot be started: the turn runs by Node\'s spawn, and its activity says so once, in plain words', async () => {
    const h = app(), s = h.create();
    const asked = vi.spyOn(runtimeJobs, 'startRuntime').mockResolvedValue({ result: 'failed', stage: 'unavailable', code: -1, retry: true });
    try {
      const a = await h.turn(s.id, 'Without the starter.');
      expect(asked).toHaveBeenCalledTimes(1);
      expect(a.delivery).toBe('acknowledged');
      expect(a.terminalResult?.state).toBe('finished');
      expect(h.lines(s.id, a.id).filter((t) => t === SPAWN_FALLBACK_LINE)).toHaveLength(1);
      expect(a.timing?.spawn).toEqual(expect.any(Number));
      expect(timingLine(a.timing)).toMatch(/; runtime process: spawn;/);
    } finally { asked.mockRestore(); }
  }, 120_000);

  // the review of 2026-11-13 (docs/DECISIONS.md, "Runtime jobs deliberately have none"): a broker that goes while the service
  // lives ends no turn and nothing a turn started
  it('the starter stops while a turn runs: nothing ends; the turn is told a new starter took it back, its reply goes on, Stop ends it through the new one, its custody is released as after any Stop, and the next turn runs', async () => {
    const h = app(), s = h.create();
    // "[slow]": the stand-in streams its reply for up to 30 s
    const sent = await h.managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Keep talking. [slow]' });
    const texts = () => h.managed.snapshot(s.id).events.filter((e) => e.actionId === sent.id && e.kind === 'text').length;
    await waitFor(() => texts() > 0 || undefined, 60_000);
    const was = brokerPid()!;
    expect(was).toBeGreaterThan(0);
    process.kill(was); // the broker this test's own service started, by its pid
    // what the owner sees: one line in the turn's activity, and the reply going on
    await waitFor(() => h.lines(s.id, sent.id).includes(STARTER_BACK_LINE) || undefined, 30_000);
    const before = texts();
    await waitFor(() => texts() > before || undefined, 15_000);
    expect(h.managed.get(s.id).execution).toBe('running');
    expect(brokerPid()).toBeGreaterThan(0);
    expect(brokerPid()).not.toBe(was);
    // Stop ends it through the new starter (its job taken back), and its custody is released on that evidence
    await h.managed.interrupt(s.id);
    const ended = await waitFor(() => { const x = h.managed.get(s.id); return !ACTIVE.includes(x.execution) && h.managed.custody.get(s.id)?.state === 'released' ? x : undefined; }, 60_000);
    expect(ended.execution).toBe('interrupted');
    expect(h.managed.custody.get(s.id)).toMatchObject({ state: 'released', submitted: true });
    expect(h.managed.custody.get(s.id)?.processes.every((p) => p.observed === 'gone')).toBe(true);
    expect(h.lines(s.id, sent.id).filter((t) => t === STARTER_BACK_LINE)).toHaveLength(1);
    expect(h.lines(s.id, sent.id).filter((t) => t === STARTER_LOST_LINE || t === SPAWN_FALLBACK_LINE)).toEqual([]);
    // the next turn of the same conversation runs, through the starter
    const next = await h.turn(s.id, 'After the starter came back.');
    expect(next.timing?.starter).toEqual(expect.any(Number));
    expect(h.lines(s.id, next.id).filter((t) => t === STARTER_BACK_LINE || t === STARTER_LOST_LINE || t === SPAWN_FALLBACK_LINE)).toEqual([]);
  }, 180_000);
});
