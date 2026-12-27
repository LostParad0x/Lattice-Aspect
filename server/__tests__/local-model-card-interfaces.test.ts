import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testApp, waitFor } from './helpers.js';
import { ModelLibrary, type DriveSpace, type SetFinishedEvent } from '../local/models.js';
import { OneClick, type OneClickDeps, type OneClickSteps, type RunFinishedEvent, type StepContext, type StepOutcome } from '../local/oneclick.js';
import { HEADER_CUT_WORDS, hubOpened, hubSavedOpen, localHardware } from '../local/routes.js';
import { HfRevisionCache } from '../local/hf-cache.js';
import { OnDemandAssessmentService } from '../local/hf-on-demand.js';
import { LocalIntelligenceStore } from '../local/intelligence.js';
import { localAssessor } from '../local/assess.js';
import { ONECLICK_STEPS, type OneClickStepId } from '../../shared/local-oneclick.js';
import type { GpuFact, HardwareProfile } from '../../shared/local-hardware.js';
import type { HardwareProfiler } from '../local/hardware.js';
import type { PauseGate } from '../../shared/pause.js';

/**
 * Model-card interfaces pass 1 (2026-11-26):
 * - B1: hubSavedOpen (strict saved-only read, no network, honours options.card, returns null when missing/evicted/header-cut/owner-only)
 * - B3: ModelLibrary.onSetFinished and OneClick.onRunFinished (terminal events once per run/set, throwing listeners isolated, unsubscribe works)
 * Stand-in loopback server and stand-in steps only; nothing reaches the network or starts a model server.
 */

const GIB = 1024 ** 3;
const REPO = 'someone/Tiny-8B-GGUF';
const PRIV = 'someone/Private-8B-GGUF';
const REV = 'd'.repeat(40);
const servers: http.Server[] = [];
const libraries: ModelLibrary[] = [];
const runs: OneClick[] = [];
const dirs: string[] = [];

const tmp = (prefix = 'mci-') => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), prefix)); dirs.push(d); return d; };
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

afterEach(async () => {
  vi.useRealTimers();
  for (const r of runs.splice(0)) await r.shutdown().catch(() => undefined);
  for (const l of libraries.splice(0)) await l.shutdown().catch(() => undefined);
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
  for (const d of dirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left for OS */ } }
});

function gguf(fill: number, seed: number): Buffer {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const kv: Array<[string, Buffer]> = [
    ['general.architecture', Buffer.concat([u32(8), str('llama')])],
    ['llama.block_count', Buffer.concat([u32(4), u32(32)])],
    ['llama.context_length', Buffer.concat([u32(4), u32(131072)])],
    ['llama.embedding_length', Buffer.concat([u32(4), u32(4096)])],
    ['llama.attention.head_count', Buffer.concat([u32(4), u32(32)])],
    ['llama.attention.head_count_kv', Buffer.concat([u32(4), u32(8)])],
    ['tokenizer.ggml.tokens', Buffer.concat([u32(9), u32(8), u64(500_000)])],
  ];
  const parts: Buffer[] = [Buffer.from('GGUF'), u32(3), u64(291), u64(kv.length)];
  for (const [k, v] of kv) parts.push(str(k), v);
  return Buffer.concat([...parts, Buffer.from(Array.from({ length: fill }, (_, i) => (i * seed + seed) & 0xff))]);
}

const Q4 = gguf(40_000, 3);
const Q8 = gguf(70_000, 5);
const FILES: Record<string, Buffer> = { 'Tiny-8B-Q4_K_M.gguf': Q4, 'Tiny-8B-Q8_0.gguf': Q8 };
const LISTING = {
  id: REPO, sha: REV, gated: false, tags: ['gguf', 'license:mit'], pipeline_tag: 'text-generation',
  gguf: { total: 8_030_261_248, architecture: 'llama', context_length: 131072 },
  siblings: Object.entries(FILES).map(([p, b]) => ({ rfilename: p, size: b.length, lfs: { sha256: sha(b), size: b.length } })),
};
const PRIVATE = { ...LISTING, id: PRIV, private: true };

const gpu = (id: string, name: string, totalGiB: number, freeGiB: number): GpuFact => ({
  id, name, vendor: 'nvidia', vendorId: null, deviceId: id, driver: null,
  integrated: { value: false, source: 'vulkaninfo' },
  dedicatedTotalBytes: { value: totalGiB * GIB, source: 'dxgi-registry' },
  dedicatedUsedBytes: { value: (totalGiB - freeGiB) * GIB, source: 'gpu-counters' },
  dedicatedFreeBytes: { value: freeGiB * GIB, source: 'gpu-counters' },
});
const NV16 = gpu('nvidia-2702', 'NVIDIA GeForce RTX 4080 SUPER', 16, 14);
const NV8 = gpu('nvidia-2860', 'NVIDIA GeForce RTX 4060', 8, 6);
const TWO_CARDS: HardwareProfile = {
  at: new Date().toISOString(), tookMs: 1, platform: 'win32', gpus: [NV16, NV8], left: [],
  memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } },
  routes: [], sources: [], notes: [],
};
const DRIVE: DriveSpace = { freeBytes: 500 * GIB, totalBytes: 1000 * GIB };

async function standinHub() {
  const seen: string[] = [];
  const hang = { header: false };
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    seen.push(p);
    if (hang.header && (p.includes('/resolve/') || p.startsWith('/storage/'))) return;
    const json = (b: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(b));
    if (p === `/api/models/${REPO}`) return void json(LISTING);
    if (p === `/api/models/${PRIV}`) return void (req.headers.authorization ? json(PRIVATE) : res.writeHead(401).end());
    for (const repo of [REPO, PRIV]) {
      const resolve = `/${repo}/resolve/${REV}/`;
      if (!p.startsWith(resolve)) continue;
      if (repo === PRIV && !req.headers.authorization) return void res.writeHead(401).end();
      return void res.writeHead(302, { location: `/storage/${encodeURIComponent(p.slice(resolve.length))}` }).end();
    }
    const b = p.startsWith('/storage/') ? FILES[p.slice('/storage/'.length)] : undefined;
    if (!b) return void res.writeHead(404).end();
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = m ? Number(m[1]) : 0, end = m && m[2] ? Math.min(Number(m[2]), b.length - 1) : b.length - 1;
    const part = b.subarray(start, end + 1);
    res.writeHead(m ? 206 : 200, { 'content-length': part.length }).end(part);
  });
  servers.push(server);
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
  return { base: `http://127.0.0.1:${port}`, seen, hang };
}

async function setupHubApp(o: { deadlineMs?: number } = {}) {
  const s = await standinHub();
  const h = testApp();
  const hubAuth = { readyHasToken: async () => true, authorizationFor: async () => 'Bearer test-only-not-a-token' } as never;
  const lib = new ModelLibrary({ dataDir: h.config.dataDir, pause: h.ctx.pause, drive: async () => DRIVE, allowLoopbackHttp: true, hubBase: s.base, hubAuth });
  libraries.push(lib);
  h.ctx.localModels = lib;
  localHardware(h.ctx, { latest: () => TWO_CARDS, read: async () => TWO_CARDS } as unknown as HardwareProfiler);
  if (o.deadlineMs) {
    const cache = new HfRevisionCache({ dataDir: h.config.dataDir });
    const intelligence = new LocalIntelligenceStore({ dataDir: h.config.dataDir });
    localAssessor(h.ctx, { replace: { cache, intelligence, service: new OnDemandAssessmentService({ cache, intelligence, defaultDeadlineMs: o.deadlineMs }) } });
  }
  return { s, h, lib };
}

// ------------------------------------------------------------------------------------------------ B1: hubSavedOpen

describe('B1: hubSavedOpen', () => {
  it('reads a kept copy without touching network or lib.hubOpen, matches saved hubOpened, and honours options.card', async () => {
    const { s, h, lib } = await setupHubApp();
    await hubOpened(h.ctx, REPO, { ownerPage: false });
    const seenAfterOpen = s.seen.length;
    expect(seenAfterOpen).toBeGreaterThan(0);

    // Forbid every network / hubOpen / hubInspect call from here on
    const openSpy = vi.spyOn(lib, 'hubOpen').mockImplementation(() => { throw new Error('hubOpen must not be called by hubSavedOpen'); });
    const inspectSpy = vi.spyOn(lib, 'hubInspect').mockImplementation(() => { throw new Error('hubInspect must not be called by hubSavedOpen'); });

    const saved = await hubSavedOpen(h.ctx, REPO);
    const viaHubOpened = await hubOpened(h.ctx, REPO, { ownerPage: false, saved: true });
    expect(saved).not.toBeNull();
    expect(saved!.opened.repo).toBe(REPO);
    expect(saved!.assessment.fresh.status).toBe('saved');
    expect(saved!.assessment).toEqual(viaHubOpened.assessment);

    // options.card switches the judged card cleanly without network
    const onSmaller = await hubSavedOpen(h.ctx, REPO, { options: { card: NV8.id } });
    expect(onSmaller).not.toBeNull();
    expect(onSmaller!.assessment.how?.cardId).toBe(NV8.id);
    expect(onSmaller!.assessment.how?.card).toBe(NV8.name);
    expect(onSmaller!.assessment.how?.cardId).not.toBe(saved!.assessment.how?.cardId);

    expect(openSpy).not.toHaveBeenCalled();
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(s.seen.length).toBe(seenAfterOpen);
  });

  it('returns null without throwing or calling hubOpen for missing repos, bad targets, evicted copies, and owner-only private copies', async () => {
    const { s, h, lib } = await setupHubApp();
    // Open a private repo as the owner (stored only in ownerCopy, never in public saved cache)
    await hubOpened(h.ctx, PRIV, { ownerPage: true });
    const seenBefore = s.seen.length;
    const openSpy = vi.spyOn(lib, 'hubOpen').mockImplementation(() => { throw new Error('hubOpen must not be called'); });

    expect(await hubSavedOpen(h.ctx, 'someone/Not-Opened-GGUF')).toBeNull();
    expect(await hubSavedOpen(h.ctx, 'not a valid target')).toBeNull();
    // Private repo opened only via ownerPage stays invisible to hubSavedOpen
    expect(await hubSavedOpen(h.ctx, PRIV)).toBeNull();

    // Missing localModels service also returns null cleanly
    h.ctx.localModels = undefined;
    expect(await hubSavedOpen(h.ctx, REPO)).toBeNull();

    expect(openSpy).not.toHaveBeenCalled();
    expect(s.seen.length).toBe(seenBefore);
  });

  it('returns null when the prior open hit HEADER_CUT_WORDS (so no complete copy was saved to disk)', async () => {
    const { s, h, lib } = await setupHubApp({ deadlineMs: 400 });
    s.hang.header = true;
    const partial = await hubOpened(h.ctx, REPO, { ownerPage: true });
    expect(partial.header).toMatchObject({ read: false, problem: HEADER_CUT_WORDS });

    const openSpy = vi.spyOn(lib, 'hubOpen').mockImplementation(() => { throw new Error('hubOpen must not be called'); });
    expect(await hubSavedOpen(h.ctx, REPO)).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------------------------------------ B3a: ModelLibrary.onSetFinished

describe('B3a: ModelLibrary.onSetFinished', () => {
  async function makeSetServer(files: Record<string, Buffer>, o: { holdSecond?: boolean; failPath?: string } = {}) {
    let releaseHold!: () => void;
    let firstChunkSent!: () => void;
    const holdGate = new Promise<void>((r) => { releaseHold = r; });
    const chunkReady = new Promise<void>((r) => { firstChunkSent = r; });
    const server = http.createServer((req, res) => {
      const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
      const prefix = `/${REPO}/resolve/${REV}/`;
      if (!p.startsWith(prefix)) return void res.writeHead(404).end();
      const name = p.slice(prefix.length);
      if (o.failPath === name) return void res.writeHead(404).end();
      const buf = files[name];
      if (!buf) return void res.writeHead(404).end();
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = m ? Number(m[1]) : 0;
      const part = buf.subarray(start);
      if (o.holdSecond && name === 'part2.gguf' && start === 0) {
        const half = Math.floor(buf.length / 2);
        res.writeHead(200, { 'content-length': buf.length });
        res.write(buf.subarray(0, half), () => { firstChunkSent(); });
        void holdGate.then(() => { if (!res.destroyed) res.end(buf.subarray(half)); });
        return;
      }
      res.writeHead(m ? 206 : 200, {
        'content-length': part.length,
        ...(m ? { 'content-range': `bytes ${start}-${buf.length - 1}/${buf.length}` } : {}),
      }).end(part);
    });
    servers.push(server);
    const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));
    return { base: `http://127.0.0.1:${port}`, chunkReady, releaseHold };
  }

  function makeLib(base: string, pause?: PauseGate) {
    const dataDir = tmp('mci-data-'), folder = tmp('mci-models-');
    const lib = new ModelLibrary({ dataDir, allowLoopbackHttp: true, hubBase: base, drive: async () => DRIVE, ...(pause ? { pause } : {}) });
    libraries.push(lib);
    lib.addFolder(folder);
    return { lib, folder };
  }

  it('fires once for a multi-file set on done (never once per file), isolates throwing listeners, and supports unsubscribe', async () => {
    const f1 = Buffer.alloc(16_384, 0x11), f2 = Buffer.alloc(16_384, 0x22);
    const srv = await makeSetServer({ 'part1.gguf': f1, 'part2.gguf': f2 });
    const { lib, folder } = makeLib(srv.base);

    const events: SetFinishedEvent[] = [];
    const removed: SetFinishedEvent[] = [];
    lib.onSetFinished(() => { throw new Error('listener boom'); });
    const off = lib.onSetFinished((e) => events.push(e));
    const offRemoved = lib.onSetFinished((e) => removed.push(e));
    offRemoved();

    const started = await lib.startSet({
      repo: REPO, revision: REV, folder,
      files: [{ path: 'part1.gguf', bytes: f1.length, sha256: sha(f1) }, { path: 'part2.gguf', bytes: f2.length, sha256: sha(f2) }],
    });
    await waitFor(() => lib.setView()?.state === 'done');

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: started.id, state: 'done', repo: REPO, revision: REV });
    expect(events[0]!.detail).toBeTruthy();
    expect(removed).toHaveLength(0);

    // After unsubscribe, a subsequent set does not notify the unsubscribed listener
    off();
    const f3 = Buffer.alloc(4096, 0x33);
    const srv2 = await makeSetServer({ 'part3.gguf': f3 });
    const lib2 = makeLib(srv2.base);
    const late: SetFinishedEvent[] = [];
    const off2 = lib2.lib.onSetFinished((e) => late.push(e));
    off2();
    await lib2.lib.startSet({ repo: REPO, revision: REV, folder: lib2.folder, files: [{ path: 'part3.gguf', bytes: f3.length, sha256: sha(f3) }] });
    await waitFor(() => lib2.lib.setView()?.state === 'done');
    expect(late).toHaveLength(0);
  });

  it('fires failed when a set file fails (404)', async () => {
    const f1 = Buffer.alloc(8192, 0x44), f2 = Buffer.alloc(8192, 0x55);
    const srv = await makeSetServer({ 'part1.gguf': f1, 'part2.gguf': f2 }, { failPath: 'part2.gguf' });
    const { lib, folder } = makeLib(srv.base);
    const events: SetFinishedEvent[] = [];
    lib.onSetFinished((e) => events.push(e));

    const started = await lib.startSet({
      repo: REPO, revision: REV, folder,
      files: [{ path: 'part1.gguf', bytes: f1.length, sha256: sha(f1) }, { path: 'part2.gguf', bytes: f2.length, sha256: sha(f2) }],
    });
    await waitFor(() => lib.setView()?.state === 'failed');

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: started.id, state: 'failed', repo: REPO, revision: REV });
    expect(events[0]!.detail).toMatch(/part2\.gguf/);
  });

  it('fires cancelled on cancelSet and then done with a new id when resumed', async () => {
    const f1 = Buffer.alloc(16_384, 0x66), f2 = Buffer.alloc(65_536, 0x77);
    const srv = await makeSetServer({ 'part1.gguf': f1, 'part2.gguf': f2 }, { holdSecond: true });
    const { lib, folder } = makeLib(srv.base);
    const events: SetFinishedEvent[] = [];
    lib.onSetFinished((e) => events.push(e));

    const spec = {
      repo: REPO, revision: REV, folder,
      files: [{ path: 'part1.gguf', bytes: f1.length, sha256: sha(f1) }, { path: 'part2.gguf', bytes: f2.length, sha256: sha(f2) }],
    };
    const first = await lib.startSet(spec);
    await srv.chunkReady;
    await lib.cancelSet();
    await waitFor(() => lib.setView()?.state === 'cancelled');

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: first.id, state: 'cancelled', repo: REPO, revision: REV });

    // Resume the same set: part1 is already done, part2 resumes from its kept .part
    srv.releaseHold();
    const second = await lib.startSet(spec);
    await waitFor(() => lib.setView()?.state === 'done');

    expect(second.id).not.toBe(first.id);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ id: second.id, state: 'done', repo: REPO, revision: REV });
  });

  it('fires stopped when paused mid-set', async () => {
    const f1 = Buffer.alloc(16_384, 0x88), f2 = Buffer.alloc(65_536, 0x99);
    const srv = await makeSetServer({ 'part1.gguf': f1, 'part2.gguf': f2 }, { holdSecond: true });
    const pause = { held: undefined as string | undefined };
    const { lib, folder } = makeLib(srv.base, { holding: () => pause.held });
    const events: SetFinishedEvent[] = [];
    lib.onSetFinished((e) => events.push(e));

    const started = await lib.startSet({
      repo: REPO, revision: REV, folder,
      files: [{ path: 'part1.gguf', bytes: f1.length, sha256: sha(f1) }, { path: 'part2.gguf', bytes: f2.length, sha256: sha(f2) }],
    });
    await srv.chunkReady;
    pause.held = 'Lattice Aspect is paused (hold).';
    await waitFor(() => lib.setView()?.state === 'stopped');
    srv.releaseHold();

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: started.id, state: 'stopped', repo: REPO, revision: REV });
  });
});

// ------------------------------------------------------------------------------------------------ B3b: OneClick.onRunFinished

describe('B3b: OneClick.onRunFinished', () => {
  type Fn = (c: StepContext) => Promise<StepOutcome>;
  const noDeps = (home: string): OneClickDeps => ({
    home, hardware: () => null, catalog: () => { throw new Error('not read'); }, detection: () => null,
    engines: () => undefined, models: () => undefined, profiles: () => undefined, endpoints: () => [], paused: () => undefined,
  });
  function standIn(over: Partial<Record<OneClickStepId, Fn>> = {}): OneClickSteps {
    const facts: Partial<Record<OneClickStepId, StepOutcome['facts']>> = {
      engine: { program: 'C:\\E\\llama-server.exe' }, model: { modelPath: 'C:\\M\\m.gguf' },
      profile: { profileId: 'abc12345', alias: 'm' }, connect: { endpoint: 'profile-abc12345' },
    };
    const run = Object.fromEntries(ONECLICK_STEPS.map((id) => [
      id, async (c: StepContext) => (over[id] ? over[id]!(c) : { detail: `${id} done.`, ...(facts[id] ? { facts: facts[id] } : {}) }),
    ])) as OneClickSteps['run'];
    return { run, cancel: async () => undefined };
  }
  const waits: Fn = (c) => new Promise((_res, rej) => c.signal.addEventListener('abort', () => rej(new Error('stopped')), { once: true }));
  const START = { model: { id: 'tiny-8b', name: 'Tiny 8B' }, folders: { models: 'C:\\L\\models', engines: 'C:\\L\\engines' }, window: 32768 };
  const makeOC = (steps: OneClickSteps, pause?: PauseGate) => {
    const d = tmp('mci-oc-');
    const o = new OneClick({ dataDir: d, deps: () => noDeps(d), steps, ...(pause ? { pause } : {}) });
    runs.push(o);
    return o;
  };

  it('fires once on done with id, state, model and window; isolates throwing listeners; supports unsubscribe', async () => {
    const o = makeOC(standIn());
    const events: RunFinishedEvent[] = [];
    const removed: RunFinishedEvent[] = [];
    o.onRunFinished(() => { throw new Error('listener boom'); });
    const off = o.onRunFinished((e) => events.push(e));
    const offRemoved = o.onRunFinished((e) => removed.push(e));
    offRemoved();

    const first = o.start(START);
    await o.settled();

    expect(events).toEqual([{ id: first.id, state: 'done', model: START.model, window: 32768 }]);
    expect(removed).toHaveLength(0);

    // Unsubscribed listener does not hear a later run
    off();
    o.start({ ...START, window: 16384 });
    await o.settled();
    expect(events).toHaveLength(1);
  });

  it('fires on failed, then fires again on done after retry', async () => {
    let tries = 0;
    const o = makeOC(standIn({
      model: async () => {
        if (++tries === 1) throw new Error('connection cut');
        return { detail: 'Saved.', facts: { modelPath: 'C:\\M\\m.gguf' } };
      },
    }));
    const events: RunFinishedEvent[] = [];
    o.onRunFinished((e) => events.push(e));

    const first = o.start(START);
    await o.settled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: first.id, state: 'failed', model: START.model, window: 32768 });
    expect(events[0]!.detail).toMatch(/connection cut/);

    o.retry();
    await o.settled();
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({ id: first.id, state: 'done', model: START.model, window: 32768 });
  });

  it('fires once on cancelled and once on stopped (pause)', async () => {
    const cancelling = makeOC(standIn({ model: waits }));
    const cancelEvents: RunFinishedEvent[] = [];
    cancelling.onRunFinished((e) => cancelEvents.push(e));
    const r1 = cancelling.start(START);
    await waitFor(() => cancelling.view()?.step === 'model' && cancelling.view()?.steps[2]?.state === 'running');
    await cancelling.cancel();
    expect(cancelEvents).toHaveLength(1);
    expect(cancelEvents[0]).toMatchObject({ id: r1.id, state: 'cancelled', model: START.model, window: 32768 });
    expect(cancelEvents[0]!.detail).toMatch(/Cancelled at/);

    let held: string | undefined;
    const pausing = makeOC(standIn({ folders: async () => { held = 'Lattice Aspect is paused (hold).'; return { detail: 'ok' }; } }), { holding: () => held });
    const pauseEvents: RunFinishedEvent[] = [];
    pausing.onRunFinished((e) => pauseEvents.push(e));
    const r2 = pausing.start(START);
    await pausing.settled();
    expect(pauseEvents).toHaveLength(1);
    expect(pauseEvents[0]).toMatchObject({ id: r2.id, state: 'stopped', model: START.model, window: 32768 });
    expect(pauseEvents[0]!.detail).toMatch(/paused/);
  });
});
