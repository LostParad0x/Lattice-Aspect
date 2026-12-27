import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexManagedAdapter, DISCOVERY_FRESH_MS, DISCOVERY_SERVE_MS } from '../agents/managed/codex.js';
import type { RuntimeControl, RuntimeSink } from '../agents/managed/contract.js';
import { runtimeFixture } from './managed-runtime-fixture.js';

/**
 * Codex's discovery no longer holds a send every ten minutes (2026-11-13; DISCOVERY_FRESH_MS, DISCOVERY_SERVE_MS in
 * server/agents/managed/codex.ts). The cache's rules with a stand-in discovery and a fake clock; then, with the fixture
 * runtime (no real Codex, provider or account), a send that does not wait for the discovery beside it, and an answer that
 * turned out stale: refused by the turn's own inventory check, as before, and the next send discovers afresh.
 */
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Entry = { at: number; value: Promise<unknown>; ok?: boolean; refreshing?: boolean; failedAt?: number };
const MIN = 60_000;
function cacheOf(paused: () => unknown = () => undefined) {
  const adapter = new CodexManagedAdapter({ path: 'C:/fixture/codex.exe', needsShell: false }, {}, { account: 'chatgpt', modelProvider: 'openai' }, undefined, { home: 'C:/fixture/home' }, () => [], paused);
  const map = new Map<string, Entry>();
  const asked: Array<{ limitMs?: number; settle: (v: unknown) => void; fail: (e: Error) => void }> = [];
  const discover = (limitMs?: number) => new Promise<unknown>((settle, fail) => { asked.push({ limitMs, settle, fail }); });
  const get = (key = 'home|folder') => (adapter as unknown as { discovery(m: Map<string, Entry>, k: string, d: typeof discover): Promise<unknown> }).discovery(map, key, discover);
  return { map, asked, get };
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe('the discovery cache', () => {
  it('a fresh answer, and one being discovered, are used as they are', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const c = cacheOf();
    const first = c.get(), again = c.get();
    expect(again).toBe(first);
    expect(c.asked).toHaveLength(1);
    expect(c.asked[0]!.limitMs).toBeUndefined(); // a cold discovery: the send waits for it, as before
    c.asked[0]!.settle('A'); await flush();
    vi.advanceTimersByTime(DISCOVERY_FRESH_MS - MIN);
    expect(await c.get()).toBe('A');
    expect(c.asked).toHaveLength(1);
  });

  it('past ten minutes and within the hour, the answer is used at once and discovered again beside the send', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const c = cacheOf();
    const first = c.get(); c.asked[0]!.settle('A'); await first; await flush();
    vi.advanceTimersByTime(DISCOVERY_FRESH_MS + MIN);
    const refreshedAt = Date.now();
    expect(await c.get()).toBe('A');
    expect(c.asked).toHaveLength(2);
    expect(c.asked[1]!.limitMs).toBe(60_000);
    // one at a time for this home and folder
    expect(await c.get()).toBe('A');
    expect(c.asked).toHaveLength(2);
    c.asked[1]!.settle('B'); await flush();
    expect(c.map.get('home|folder')).toMatchObject({ at: refreshedAt, ok: true });
    expect(await c.get()).toBe('B');
    expect(c.asked).toHaveLength(2);
  });

  it('past the hour, or with none, the send discovers first and waits, as before', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const c = cacheOf();
    const first = c.get(); c.asked[0]!.settle('A'); await first; await flush();
    vi.advanceTimersByTime(DISCOVERY_SERVE_MS + MIN);
    const cold = c.get();
    expect(c.asked).toHaveLength(2);
    expect(c.asked[1]!.limitMs).toBeUndefined();
    let got: unknown; void cold.then((v) => { got = v; });
    await flush();
    expect(got).toBeUndefined(); // waiting for the discovery
    c.asked[1]!.settle('C'); await flush();
    expect(got).toBe('C');
  });

  it('nothing is discovered beside a send while Pause holds', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let held: string | undefined;
    const c = cacheOf(() => held);
    const first = c.get(); c.asked[0]!.settle('A'); await first; await flush();
    vi.advanceTimersByTime(DISCOVERY_FRESH_MS + MIN);
    held = 'Paused by the owner';
    expect(await c.get()).toBe('A');
    expect(c.asked).toHaveLength(1);
    held = undefined;
    expect(await c.get()).toBe('A');
    expect(c.asked).toHaveLength(2);
    c.asked[1]!.settle('B'); await flush();
  });

  it('at most two discoveries beside sends at once, in all', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const c = cacheOf();
    for (const key of ['a', 'b', 'c']) { const p = c.get(key); c.asked.at(-1)!.settle(key); await p; }
    await flush();
    vi.advanceTimersByTime(DISCOVERY_FRESH_MS + MIN);
    for (const key of ['a', 'b', 'c']) expect(await c.get(key)).toBe(key);
    expect(c.asked.slice(3).map((a) => a.limitMs)).toEqual([60_000, 60_000]);
    c.asked[3]!.settle('a2'); await flush();
    expect(await c.get('c')).toBe('c');
    expect(c.asked).toHaveLength(6); // the slot freed is taken by c's
    c.asked[4]!.settle('b2'); c.asked[5]!.settle('c2'); await flush();
  });

  it('a discovery that fails beside a send keeps the answer, and is not tried again for a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const c = cacheOf();
    const first = c.get(); c.asked[0]!.settle('A'); await first; await flush();
    vi.advanceTimersByTime(DISCOVERY_FRESH_MS + MIN);
    await c.get(); c.asked[1]!.fail(new Error('Codex did not start')); await flush();
    expect(await c.get()).toBe('A');
    expect(c.asked).toHaveLength(2);
    vi.advanceTimersByTime(MIN + 1000);
    expect(await c.get()).toBe('A');
    expect(c.asked).toHaveLength(3);
    c.asked[2]!.settle('B'); await flush();
  });

  it('a discovery beside a send that never answers is given up after its time limit and frees its place', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const c = cacheOf();
    const first = c.get(); c.asked[0]!.settle('A'); await first; await flush();
    vi.advanceTimersByTime(DISCOVERY_FRESH_MS + MIN);
    await c.get();
    expect(c.map.get('home|folder')?.refreshing).toBe(true);
    vi.advanceTimersByTime(65_000); await flush();
    expect(c.map.get('home|folder')).toMatchObject({ refreshing: false, ok: true });
    expect((CodexManagedAdapter as unknown as { refreshes: number }).refreshes).toBe(0);
    expect(await c.get()).toBe('A');
  });

  it('an answer forgotten by a refused turn is never brought back by the discovery that was running beside it', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const c = cacheOf();
    const first = c.get(); c.asked[0]!.settle('A'); await first; await flush();
    vi.advanceTimersByTime(DISCOVERY_FRESH_MS + MIN);
    await c.get();
    c.map.delete('home|folder'); // forgetDisables, after a refusal
    c.asked[1]!.settle('stale B'); await flush();
    expect(c.map.has('home|folder')).toBe(false);
    const next = c.get();
    expect(c.asked[2]!.limitMs).toBeUndefined(); // the next send discovers afresh and waits, as before
    c.asked[2]!.settle('fresh'); expect(await next).toBe('fresh');
  });
});

// The fixture runtime, as codex-tool-backends.test.ts runs it with the subscription profile.
const base = { policy: 'workspace', trustRuntime: true, model: 'fixture-model', access: 'standard' } as any;
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* an owned fixture may hold it briefly */ } });
function subscribed(mode: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aos-discovery-'))); roots.push(root);
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', mode)], needsShell: false };
  const adapter = new CodexManagedAdapter(binary, { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root }, { account: 'chatgpt', modelProvider: 'openai' }, undefined, { home: path.join(home, '.codex'), skillSettleMs: 400 });
  const sink = { binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r: RuntimeControl) => { void r.respond({ decision: 'cancel' }); } } as unknown as RuntimeSink;
  const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const spawns = () => calls().filter(c => c.fixture === 'argv').length;
  const key = `${path.join(home, '.codex')}|${path.resolve(root)}`.toLowerCase();
  return { root, adapter, calls, spawns, key, send: () => adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { ...base, grants: ['browser'], accessContract: 5 } }, sink) };
}
// The fixture's feature list stops a subscription turn at a later check, so these go as far as the thread: past the skill check.
const pastSkills = { error: expect.stringMatching(/skill inventory/) };
const statics = CodexManagedAdapter as unknown as { discovered: Map<string, Entry>; plugins: Map<string, Entry>; refreshes: number };
async function until(check: () => boolean, ms = 20_000) { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); } }
/** Every clock in this process moved on by `by` ms (timers and the fixture's own clock are untouched). */
function later(by: number) { const real = Date.now.bind(Date); vi.spyOn(Date, 'now').mockImplementation(() => real() + by); }

describe('a send with an answer past ten minutes', () => {
  it('does not wait for the discovery beside it, and the next send uses what it found', async () => {
    const t = subscribed('elicit-remote');
    const first = t.send(); expect(await first.done).not.toMatchObject(pastSkills); await first.close();
    // the discoveries beside a send are held until the send has finished, so it cannot have waited for them
    const withRpc = (CodexManagedAdapter.prototype as unknown as { withRpc: (...a: unknown[]) => Promise<unknown> }).withRpc;
    const held: Array<() => void> = [], beside: unknown[] = [], cold: unknown[] = [];
    vi.spyOn(t.adapter as unknown as { withRpc: typeof withRpc }, 'withRpc').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (args[5] === undefined) { cold.push(args); return withRpc.apply(this, args); }
      beside.push(args);
      return new Promise((resolve, reject) => { held.push(() => { withRpc.apply(this, args).then(resolve, reject); }); });
    });
    later(DISCOVERY_FRESH_MS + MIN);
    const before = t.spawns();
    const second = t.send(); expect(await second.done).not.toMatchObject(pastSkills); await second.close();
    expect(cold).toHaveLength(0);
    expect(beside).toHaveLength(2); // the user's settings and the installed plugins, each beside the send
    expect(held).toHaveLength(2);
    expect(t.spawns() - before).toBe(1); // only the turn's own Codex ran before the send was done
    for (const go of held.splice(0)) go();
    await until(() => statics.refreshes === 0);
    expect(Date.now() - statics.discovered.get(t.key)!.at).toBeLessThan(DISCOVERY_FRESH_MS);
    const between = t.spawns();
    const third = t.send(); expect(await third.done).not.toMatchObject(pastSkills); await third.close();
    expect([cold.length, beside.length, t.spawns() - between]).toEqual([0, 2, 1]);
  }, 90_000);

  it('turned out stale: the turn refuses before input as before, and the next send discovers afresh and passes', async () => {
    const t = subscribed('elicit-newremote');
    // as before: the first send's discovery has not seen the skill that appears once a turn starts; it is refused
    const first = t.send(); expect(await first.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/Still on: work-pets:create-pet/) }); await first.close();
    const second = t.send(); expect(await second.done).not.toMatchObject(pastSkills); await second.close();
    // the plugin skills as discovered before the skill appeared, and past ten minutes
    const fresh = await statics.plugins.get(t.key)!.value as { plugins: string[]; skills: string[] };
    expect(fresh.skills).toContain('work-pets:create-pet');
    statics.plugins.set(t.key, { at: Date.now() - DISCOVERY_FRESH_MS - MIN, value: Promise.resolve({ ...fresh, skills: fresh.skills.filter(s => s !== 'work-pets:create-pet') }), ok: true });
    const sent = t.calls().filter(c => c.method === 'thread/start' || c.method === 'turn/start').length;
    const third = t.send();
    expect(await third.done).toMatchObject({ state: 'failed', error: expect.stringMatching(/Still on: work-pets:create-pet\. No message was sent; sending again checks your Codex skills afresh/) }); await third.close();
    expect(t.calls().filter(c => c.method === 'thread/start' || c.method === 'turn/start')).toHaveLength(sent);
    // the discovery that ran beside it does not bring the forgotten answer back
    await until(() => statics.refreshes === 0);
    expect(statics.plugins.has(t.key)).toBe(false);
    const before = t.spawns();
    const fourth = t.send(); expect(await fourth.done).not.toMatchObject(pastSkills); await fourth.close();
    expect(t.spawns() - before).toBeGreaterThan(1); // discovered first, then the turn
    expect(t.calls().filter(c => c.method === 'thread/start').at(-1).params.config.skills.config).toContainEqual({ name: 'work-pets:create-pet', enabled: false });
  }, 120_000);
});
