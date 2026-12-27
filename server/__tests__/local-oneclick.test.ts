import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { testApp, call, NO_PAGE_KEY } from './helpers.js';
import { OneClick, oneClickSteps, readDrive, type OneClickDeps, type OneClickSteps, type StepContext, type StepOutcome } from '../local/oneclick.js';
import { localCatalog, oneClickDeps } from '../local/routes.js';
import { userPaths } from '../lib/user-paths.js';
import { ONECLICK_STEPS, ONECLICK_STEP_WORDS, type OneClickRunView, type OneClickStepId } from '../../shared/local-oneclick.js';
import type { GpuFact, HardwareProfile } from '../../shared/local-hardware.js';
import type { PauseGate } from '../../shared/pause.js';

/**
 * The one-click setup's run (2026-11-22): the state machine with stand-in steps (each step done, each failing, Try again
 * resuming, Cancel, a restart mid-run, the pause, a shutdown), the real folders step against a fresh home, and the routes'
 * guards. Every step here is a stand-in but the folders step; nothing downloads, installs or starts.
 */

const GIB = 1024 ** 3;
const dirs: string[] = [];
const runs: OneClick[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'oneclick-')); dirs.push(d); return d; };
afterEach(async () => {
  for (const r of runs.splice(0)) await r.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const gpu = (name: string, vendor: GpuFact['vendor'], deviceId: string, totalBytes: number, freeBytes: number): GpuFact => ({ id: `${vendor}-${deviceId}`, name, vendor, vendorId: null, deviceId, driver: null, integrated: { value: false, source: 'vulkaninfo' },
  dedicatedTotalBytes: { value: totalBytes, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: totalBytes - freeBytes, source: 'gpu-counters' }, dedicatedFreeBytes: { value: freeBytes, source: 'gpu-counters' } });
const NV16: HardwareProfile = { at: new Date().toISOString(), tookMs: 1, platform: 'win32', gpus: [gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * 1024 ** 2, 14 * GIB)], left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };

/** Deps that read nothing real (the run tests never make a plan). */
const noDeps = (home: string): OneClickDeps => ({ home, hardware: () => null, catalog: () => { throw new Error('not read'); }, detection: () => null, engines: () => undefined, models: () => undefined, profiles: () => undefined, endpoints: () => [], paused: () => undefined });

type Fn = (c: StepContext) => Promise<StepOutcome>;
/** Stand-in steps that record each call; a step answers its override, else "done" with the facts the next ones read. */
function standIn(over: Partial<Record<OneClickStepId, Fn>> = {}) {
  const calls: OneClickStepId[] = [], cancels: OneClickStepId[] = [], seen: Partial<Record<OneClickStepId, StepContext>> = {};
  const facts: Partial<Record<OneClickStepId, StepOutcome['facts']>> = { engine: { program: 'C:\\E\\llama-server.exe' }, model: { modelPath: 'C:\\M\\m.gguf' }, profile: { profileId: 'abc12345', alias: 'm' }, connect: { endpoint: 'profile-abc12345' } };
  const run = Object.fromEntries(ONECLICK_STEPS.map((id) => [id, async (c: StepContext) => { calls.push(id); seen[id] = c; return over[id] ? over[id]!(c) : { detail: `${id} done.`, ...(facts[id] ? { facts: facts[id] } : {}) }; }])) as OneClickSteps['run'];
  return { steps: { run, cancel: async (step: OneClickStepId) => { cancels.push(step); } } satisfies OneClickSteps, calls, cancels, seen };
}
/** A step that waits until the run is cancelled or stopped, then ends as a stopped job would. */
const waits: Fn = (c) => new Promise((_resolve, reject) => c.signal.addEventListener('abort', () => reject(new Error('stopped by its own cancel')), { once: true }));
const START = { model: { id: 'qwen35-9b-q4km', name: 'Qwen3.5 9B' }, folders: { models: 'C:\\L\\models', engines: 'C:\\L\\engines' } };
const make = (s: OneClickSteps, dataDir = tmp(), pause?: PauseGate) => { const o = new OneClick({ dataDir, deps: () => noDeps(dataDir), steps: s, ...(pause ? { pause } : {}) }); runs.push(o); return o; };
const states = (v: OneClickRunView | null) => v?.steps.map((s) => `${s.id}:${s.state}`).join(' ');
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); expect(ok()).toBe(true); };

describe('the run, step by step (stand-in steps)', () => {
  it('every step done, in order, each fact carried to the next; kept in run.json', async () => {
    const s = standIn(), dataDir = tmp(), o = make(s.steps, dataDir);
    const first = o.start(START);
    expect(first).toMatchObject({ state: 'running', model: START.model, folders: START.folders });
    await o.settled();
    const v = o.view()!;
    expect(s.calls).toEqual([...ONECLICK_STEPS]);
    expect(v).toMatchObject({ state: 'done', step: null, facts: { program: 'C:\\E\\llama-server.exe', modelPath: 'C:\\M\\m.gguf', profileId: 'abc12345', alias: 'm', endpoint: 'profile-abc12345' } });
    expect(states(v)).toBe('folders:done engine:done model:done profile:done start:done connect:done');
    expect(v.steps[2]!.detail).toBe('model done.');
    expect(s.seen.start!.facts).toMatchObject({ profileId: 'abc12345', modelPath: 'C:\\M\\m.gguf' });
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'local-oneclick', 'run.json'), 'utf8'));
    expect(stored).toMatchObject({ version: 1, run: { state: 'done' }, choice: { model: 'qwen35-9b-q4km' } });
  });

  it('a skipped step says why, and the run goes on; progress is shown while a step runs and dropped when it ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = standIn({ engine: async () => ({ skipped: 'Already on this PC: llama.cpp b1, installed by Lattice Aspect.', facts: { program: 'P' } }), model: async (c) => { c.progress({ doneBytes: 5 * GIB, totalBytes: 10 * GIB, what: 'm.gguf' }); await gate; return { detail: 'Saved and verified.' }; } });
    const o = make(s.steps);
    o.start(START);
    await until(() => !!o.view()?.steps[2]?.progress);
    expect(o.view()!.steps[2]).toEqual({ id: 'model', state: 'running', progress: { doneBytes: 5 * GIB, totalBytes: 10 * GIB, what: 'm.gguf' } });
    expect(o.view()!.steps[1]).toEqual({ id: 'engine', state: 'skipped', detail: 'Already on this PC: llama.cpp b1, installed by Lattice Aspect.' });
    release();
    await o.settled();
    expect(o.view()!.steps[2]).toEqual({ id: 'model', state: 'done', detail: 'Saved and verified.' });
    expect(o.view()!.state).toBe('done');
  });

  it('each step failing: the run stops there with one sentence naming the step, and no later step runs', async () => {
    for (const id of ONECLICK_STEPS) {
      const s = standIn({ [id]: async () => { throw new Error('It broke.'); } }), o = make(s.steps);
      o.start(START);
      await o.settled();
      const v = o.view()!;
      expect(s.calls[s.calls.length - 1]).toBe(id);
      expect(s.calls).toEqual(ONECLICK_STEPS.slice(0, ONECLICK_STEPS.indexOf(id) + 1));
      expect(v).toMatchObject({ state: 'failed', step: id, detail: `"${ONECLICK_STEP_WORDS[id]}" did not finish: It broke. Try again continues from this step.` });
      expect(v.steps.find((x) => x.id === id)).toMatchObject({ state: 'failed', detail: 'It broke.' });
    }
  });

  it('Try again resumes at the failed step; the steps before it are not run again', async () => {
    let tries = 0;
    const s = standIn({ model: async () => { if (++tries === 1) throw new Error('The connection was cut.'); return { detail: 'Saved and verified.', facts: { modelPath: 'C:\\M\\m.gguf' } }; } }), o = make(s.steps);
    o.start(START);
    await o.settled();
    expect(o.view()!.state).toBe('failed');
    s.calls.length = 0;
    expect(o.retry()).toMatchObject({ state: 'running' });
    await o.settled();
    expect(s.calls).toEqual(['model', 'profile', 'start', 'connect']);
    expect(o.view()).toMatchObject({ state: 'done' });
    expect(o.view()).not.toHaveProperty('detail');
    expect(() => o.retry()).toThrow('The setup finished; there is nothing to try again.');
  });

  it('Cancel stops the step under way through its own cancel, ends the run there, and Try again continues from it', async () => {
    const s = standIn({ model: waits }), o = make(s.steps);
    o.start(START);
    await until(() => o.view()?.step === 'model' && o.view()!.steps[2]!.state === 'running');
    const v = await o.cancel();
    expect(s.cancels).toEqual(['model']);
    expect(v).toMatchObject({ state: 'cancelled', step: 'model', detail: 'Cancelled at "Download the model". Nothing was left half done; Try again continues from this step.' });
    expect(states(v)).toBe('folders:done engine:done model:stopped profile:waiting start:waiting connect:waiting');
    await expect(o.cancel()).rejects.toThrow('No setup is running.');
    // Try again starts at the stopped step: the folders and the engine are not run again
    s.calls.length = 0;
    o.retry();
    await until(() => o.view()?.steps[2]?.state === 'running');
    expect(s.calls).toEqual(['model']);
    await o.cancel();
    expect(s.cancels).toEqual(['model', 'model']);
  });

  it('a restart mid-run: the record shows it stopped at its step, and Try again on the new service continues from there', async () => {
    const dataDir = tmp(), s1 = standIn({ model: waits }), before = make(s1.steps, dataDir);
    before.start(START);
    await until(() => before.view()?.steps[2]?.state === 'running');
    // the service ends without its own shutdown (a crash): a new one reads the record as it was written
    const s2 = standIn(), after = make(s2.steps, dataDir);
    expect(after.view()).toMatchObject({ state: 'stopped', step: 'model', detail: 'Lattice Aspect closed while it was at "Download the model". Try again continues from that step.' });
    expect(states(after.view())).toBe('folders:done engine:done model:stopped profile:waiting start:waiting connect:waiting');
    after.retry();
    await after.settled();
    expect(s2.calls).toEqual(['model', 'profile', 'start', 'connect']);
    expect(after.view()!.state).toBe('done');
    await before.cancel();
  });

  it('a shutdown stops the run at its step, recorded as stopped', async () => {
    const s = standIn({ engine: waits }), o = make(s.steps);
    o.start(START);
    await until(() => o.view()?.steps[1]?.state === 'running');
    await o.shutdown();
    expect(o.view()).toMatchObject({ state: 'stopped', step: 'engine', detail: 'Lattice Aspect closed while it was at "Get the program that runs models". Try again continues from that step.' });
    expect(() => o.start(START)).toThrow('Lattice Aspect is shutting down; nothing new starts.');
  });

  it('one run at a time; nothing to cancel or try again says so; the pause stops the run before its next step', async () => {
    const s = standIn({ folders: waits }), o = make(s.steps);
    o.start(START);
    expect(() => o.start(START)).toThrow('A setup is already running. One at a time: cancel it, or wait for it to finish.');
    expect(() => o.retry()).toThrow('The setup is running.');
    await o.cancel();
    const idle = make(standIn().steps);
    await expect(idle.cancel()).rejects.toThrow('No setup is running.');
    expect(() => idle.retry()).toThrow('There is no setup to try again. Click Set it up.');
    let held: string | undefined;
    const paused = standIn({ folders: async () => { held = 'Lattice Aspect is paused (hold).'; return { detail: 'Made it.' }; } });
    const p = make(paused.steps, tmp(), { holding: () => held });
    p.start(START);
    await p.settled();
    expect(paused.calls).toEqual(['folders']);
    expect(p.view()).toMatchObject({ state: 'stopped', step: 'engine', detail: 'Lattice Aspect is paused (hold). Setting up stopped before "Get the program that runs models"; Try again continues from it once Lattice Aspect is resumed.' });
  });
});

describe('the real folders step', () => {
  it('makes the two default folders on the press, adds the models folder to the library and chooses the engines folder', async () => {
    const h = testApp(), home = tmp();
    const base = path.join(home, 'Lattice Aspect'), models = path.join(base, 'models'), engines = path.join(base, 'engines');
    const deps = (): OneClickDeps => ({ ...oneClickDeps(h.ctx), home, hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16) });
    // the plan names them and makes nothing
    const o = new OneClick({ dataDir: h.config.dataDir, deps, steps: standIn().steps });
    runs.push(o);
    const { plan } = await o.report();
    expect(plan.folders).toMatchObject({ base, models, engines });
    expect(fs.existsSync(base)).toBe(false);
    const real = oneClickSteps(deps);
    const run = { ...o.start({ model: { id: 'gpt-oss-20b-q4km', name: 'gpt-oss 20B' }, folders: { models, engines } }) };
    await o.settled();
    const out = await real.run.folders({ run, facts: {}, signal: new AbortController().signal, progress: () => undefined });
    expect(out).toEqual({ detail: `Made ${models} and ${engines}.` });
    expect(h.ctx.localModels!.list()).toEqual([models]);
    expect((await h.ctx.localEngines!.report()).folder?.path).toBe(engines);
    // pressed again, there is nothing to make
    expect(await real.run.folders({ run, facts: {}, signal: new AbortController().signal, progress: () => undefined })).toEqual({ skipped: 'The folders were already there.' });
    // a folder that does not exist yet is read at the nearest folder that does
    expect(await readDrive(path.join(home, 'nope', 'deeper'), async () => ({ freeBytes: 7, totalBytes: 9 }))).toMatchObject({ read: home, freeBytes: 7 });
  });
});

describe('the window, into the saved profile', () => {
  const PROGRAM = 'C:\\Tools\\llama\\llama-server.exe', FILE = 'C:\\M\\Qwen3.5-9B-Q4_K_M.gguf';
  /** The real profile step against stand-in services: a library holding the 9B's file with a header naming its own limit,
   * a program detection found, and launch profiles that record what is saved. Nothing is started. */
  const profileStep = async (window: number | undefined, contextLength: number) => {
    const h = testApp();
    const saved: Array<Record<string, unknown>> = [];
    // the header names the model as its file does ("Qwen3.5-9B"); the profile is named as the card and the run say it
    const facts = { version: 3, architecture: 'qwen35', name: 'Qwen3.5-9B', sizeLabel: null, parameters: null, quantization: 'Q4_K_M', quantSource: 'header', contextLength, layers: null, kvHeads: null, keyLength: null, valueLength: null, tensorCount: 1, headerBytes: 1, splitCount: null, kind: null, notes: [] };
    const library = { at: '', tookMs: 1, folders: [], download: null, notes: [], set: null, models: [{ id: 'm1', folder: 'C:\\M', path: FILE, relative: 'Qwen3.5-9B-Q4_K_M.gguf', fileName: 'Qwen3.5-9B-Q4_K_M.gguf', format: 'gguf', role: 'model', bytes: 5680522464, parts: { found: 1, expected: null }, modifiedAt: '', header: { state: 'read', facts, readBytes: 1 }, usedBy: [] }] };
    const detection = { at: '', tookMs: 1, wsl: { present: false, distros: [] }, docker: { present: false, engineRunning: false, containers: [] }, configured: [], probed: [], notes: [], backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', role: 'first', installed: true, where: [PROGRAM], running: false, processes: [], ports: [], install: { line: '', nativeWindows: true }, managed: [] }] };
    const deps = (): OneClickDeps => ({
      ...oneClickDeps(h.ctx), hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), detection: () => detection as never,
      models: () => ({ report: async () => library }) as never,
      engines: () => ({ report: async () => ({ folder: null, engines: [], detected: [], install: null, catalogFolder: '', problems: [], hardwareAt: null, detectedAt: null }) }) as never,
      profiles: () => ({ report: () => ({ profiles: [], backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 }] }), create: async (input: Record<string, unknown>) => { saved.push(input); return { profile: { ...input, id: 'abc12345' } }; } }) as never,
    });
    const run = { id: 'r', state: 'running', step: 'profile', model: { id: 'qwen35-9b-q4km', name: 'Qwen3.5 9B' }, folders: { models: 'C:\\M', engines: 'C:\\E' }, ...(window ? { window } : {}), steps: [], facts: {}, startedAt: '' } as OneClickRunView;
    const out = await oneClickSteps(deps).run.profile({ run, facts: { modelPath: FILE, program: PROGRAM }, signal: new AbortController().signal, progress: () => undefined });
    return { out, saved };
  };

  it('the plan\'s window is the one saved; above the model\'s own limit read from its file, it is lowered to it and the line says so', async () => {
    const kept = await profileStep(65536, 262144);
    expect(kept.saved).toHaveLength(1);
    // one spelling everywhere (2026-11-23): the catalog's display name, as the card and the run say it, not the header's
    expect(kept.saved[0]).toMatchObject({ name: 'Qwen3.5 9B', contextTokens: 65536, model: FILE, executable: PROGRAM, gpuLayers: 999 });
    expect(kept.out).toMatchObject({ facts: { profileId: 'abc12345', window: 65536 } });
    expect(kept.out.detail).toMatch(/^Saved as Qwen3.5 9B: 65,536 tokens, port 9931/);
    const lowered = await profileStep(65536, 32768);
    expect(lowered.saved[0]).toMatchObject({ contextTokens: 32768 });
    expect(lowered.out.detail).toMatch(/^The model's own limit, read from its file, is 32,768 tokens, so the window was lowered from 65,536 to 32,768\. Saved as Qwen3.5 9B: 32,768 tokens/);
    expect(lowered.out.facts).toMatchObject({ window: 32768 });
  });
});

describe('a model set up and running is the card\'s status', () => {
  it('after a run for a model picked from the list, and after a reload of the page or a restart of the service', async () => {
    const h = testApp(), dataDir = tmp();
    const running = { profile: { id: 'abc12345', name: 'Qwen3.5-9B', backend: 'llama-cpp', executable: 'C:\\E\\llama-server.exe', model: 'C:\\M\\m.gguf', port: 9931, contextTokens: 65536, extraArgs: [], leaveRunning: false, startTimeoutSec: 180 }, backendLabel: 'llama.cpp server', startable: true, command: { command: 'x', args: [], env: {}, line: 'x' }, state: 'running', endpointId: 'profile-abc12345', servedWindow: 65536, modelBytes: 5680522464 };
    let up = false;
    const deps = (): OneClickDeps => ({ ...oneClickDeps(h.ctx), hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }), profiles: () => ({ report: () => ({ profiles: up ? [running] : [], backends: [] }) }) as never });
    const s = standIn({ start: async () => { up = true; return { detail: 'Qwen3.5-9B answers on 127.0.0.1:9931.' }; } });
    const first = new OneClick({ dataDir, deps, steps: s.steps });
    runs.push(first);
    // The owner picks the 9B from the list (as the page sends it), then clicks Set it up
    expect((await first.report({ model: 'qwen35-9b-q4km' })).plan).toMatchObject({ state: 'offer', model: { id: 'qwen35-9b-q4km', picked: 'yours' } });
    await first.begin({ model: 'qwen35-9b-q4km', window: 65536 });
    await first.settled();
    // the page still asks with its pick: the card is the server's status, with what Open a conversation needs
    const after = await first.report({ model: 'qwen35-9b-q4km', window: 65536 });
    expect(after.run).toMatchObject({ state: 'done', facts: { profileId: 'abc12345' } });
    expect(after.plan).toMatchObject({ state: 'server', server: { profileId: 'abc12345', state: 'running', endpoint: 'profile-abc12345', model: 'qwen3.5-9b', window: 65536 } });
    // a second press with the pick is refused while it is set up; asked as another model, it is offered
    await expect(first.begin({ model: 'qwen35-9b-q4km' })).rejects.toThrow('Qwen3.5-9B is already set up and running. Choose Set up another model to set up a second one.');
    expect((await first.report({ model: 'gpt-oss-20b-q4km', another: true })).plan).toMatchObject({ state: 'offer', model: { id: 'gpt-oss-20b-q4km' } });
    // a reload asks with nothing; a restart reads the run from run.json
    expect((await first.report()).plan).toMatchObject({ state: 'server', server: { profileId: 'abc12345' } });
    const restarted = new OneClick({ dataDir, deps, steps: standIn().steps });
    runs.push(restarted);
    expect((await restarted.report({ model: 'qwen35-9b-q4km' })).plan).toMatchObject({ state: 'server', server: { profileId: 'abc12345' } });
  });
});

describe('the card the owner chooses (2026-11-23, list 3 real use)', () => {
  const TWO: HardwareProfile = { ...NV16, gpus: [gpu('AMD Radeon AI PRO R9700', 'amd', '7551', 31.86 * GIB, 31.5 * GIB), ...NV16.gpus] };
  it('the press carries it to the run; one that is not this PC\'s is refused with nothing set up', async () => {
    const h = testApp(), dataDir = tmp();
    const deps = (): OneClickDeps => ({ ...oneClickDeps(h.ctx), hardware: () => TWO, catalog: () => localCatalog(h.ctx).report(TWO), drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }), profiles: () => ({ report: () => ({ profiles: [], backends: [] }) }) as never });
    const oc = new OneClick({ dataDir, deps, steps: standIn().steps });
    runs.push(oc);
    // the plan on the 4080 alone, named in a few words: the 4B, the 35B A3B never offered there
    expect((await oc.report({ card: 'RTX 4080 SUPER' })).plan).toMatchObject({ state: 'offer', cardChosen: 'nvidia-2702', card: 'NVIDIA GeForce RTX 4080 SUPER', model: { id: 'qwen35-4b-q4km' } });
    await expect(oc.begin({ card: 'Arc B70' })).rejects.toThrow('"Arc B70" is not one of this PC\'s graphics cards (Radeon AI PRO R9700, RTX 4080 SUPER). Nothing was set up.');
    await expect(oc.begin({ card: 42 })).rejects.toThrow('Send the card as its id or its name, at most 80 characters.');
    expect((await oc.report()).run ?? null).toBeNull();
    const run = await oc.begin({ card: 'nvidia-2702' });
    expect(run).toMatchObject({ model: { id: 'qwen35-4b-q4km' }, card: { id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER' } });
    await oc.settled();
  });

  it('the real profile step saves the server on it, from the build\'s own device list; a card it cannot use stops the run', async () => {
    const h = testApp();
    const PROGRAM = 'C:\\Tools\\llama\\llama-server.exe', FILE = 'C:\\M\\Qwen3.5-4B-Q4_K_M.gguf';
    const saved: Array<Record<string, unknown>> = [];
    const library = { at: '', tookMs: 1, folders: [], download: null, notes: [], set: null, models: [{ id: 'm1', folder: 'C:\\M', path: FILE, relative: 'Qwen3.5-4B-Q4_K_M.gguf', fileName: 'Qwen3.5-4B-Q4_K_M.gguf', format: 'gguf', role: 'model', bytes: 2740937888, parts: { found: 1, expected: null }, modifiedAt: '', header: null, usedBy: [] }] };
    const detection = { at: '', tookMs: 1, wsl: { present: false, distros: [] }, docker: { present: false, engineRunning: false, containers: [] }, configured: [], probed: [], notes: [], backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', role: 'first', installed: true, where: [PROGRAM], running: false, processes: [], ports: [], install: { line: '', nativeWindows: true }, managed: [] }] };
    const devices = [{ id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER', totalMiB: 16376, freeMiB: 14336 }, { id: 'Vulkan2', name: 'AMD Radeon AI PRO R9700', totalMiB: 32624, freeMiB: 32256 }];
    const deps = (): OneClickDeps => ({
      ...oneClickDeps(h.ctx), hardware: () => TWO, catalog: () => localCatalog(h.ctx).report(TWO), detection: () => detection as never, models: () => ({ report: async () => library }) as never,
      engines: () => ({ report: async () => ({ folder: null, engines: [], detected: [], install: null, catalogFolder: '', problems: [], hardwareAt: null, detectedAt: null }) }) as never,
      profiles: () => ({ report: () => ({ profiles: [], backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 }] }), capabilities: { readCapabilities: async () => ({}), listDevices: async () => ({ executable: PROGRAM, devices }) }, create: async (input: Record<string, unknown>) => { saved.push(input); return { profile: { ...input, id: 'abc12345' } }; } }) as never,
    });
    const step = (card: { id: string; name: string }) => oneClickSteps(deps).run.profile({ run: { id: 'r', state: 'running', step: 'profile', model: { id: 'qwen35-4b-q4km', name: 'Qwen3.5 4B' }, folders: { models: 'C:\\M', engines: 'C:\\E' }, window: 131072, card, steps: [], facts: {}, startedAt: '' } as OneClickRunView, facts: { modelPath: FILE, program: PROGRAM }, signal: new AbortController().signal, progress: () => undefined });
    const out = await step({ id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER' });
    // without the choice the walk would take the roomier R9700 (Vulkan2)
    // the name of the card it chose is saved for display only (2026-11-25); the card tag stays unset, so no card rule applies
    expect(saved[0]).toMatchObject({ devices: 'Vulkan0', cardName: 'NVIDIA GeForce RTX 4080 SUPER', contextTokens: 131072, model: FILE });
    expect(saved[0]!.card).toBeUndefined();
    expect(out.detail).toMatch(/on Vulkan0 \(NVIDIA GeForce RTX 4080 SUPER\)/);
    await expect(step({ id: 'intel-e20b', name: 'Intel Arc Pro B70' })).rejects.toThrow(/could not be set up on Intel Arc Pro B70, the card you chose/);
    expect(saved).toHaveLength(1);
  });
});

describe('a model the press names that this PC is not offered', () => {
  it('is refused, never set up as the plan\'s own pick (list 3 real use, 2026-11-23: Qwen3.5 4B asked, Qwen3.6 35B A3B planned)', async () => {
    const h = testApp(), dataDir = tmp();
    const deps = (): OneClickDeps => ({ ...oneClickDeps(h.ctx), hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }), profiles: () => ({ report: () => ({ profiles: [], backends: [] }) }) as never });
    const s = standIn();
    const oc = new OneClick({ dataDir, deps, steps: s.steps });
    runs.push(oc);
    // the 35B A3B does not fit a 16 GiB card: since the card's list (2026-11-23) the plan asked for it says so, and never
    // plans another model in its place
    const plan = (await oc.report({ model: 'qwen36-35b-a3b-ud-q5km' })).plan;
    expect(plan.state).toBe('none');
    expect(plan.model).toBeUndefined();
    const why = 'Qwen3.6 35B A3B does not fit any graphics card on this PC with every layer on it, so it cannot be set up in one click. Choose another model.';
    expect(plan.why).toBe(why);
    await expect(oc.begin({ model: 'qwen36-35b-a3b-ud-q5km' })).rejects.toThrow(why);
    expect((await oc.report()).run ?? null).toBeNull();
    // a model that is offered still starts
    await oc.begin({ model: 'qwen35-9b-q4km' });
    await oc.settled();
    expect((await oc.report()).run).toMatchObject({ model: { id: 'qwen35-9b-q4km' } });
  });
});

describe('the default folder\'s home', () => {
  it('is the service\'s own per-user home (config.paths.home), so a test or a stand-in never points at the real one', async () => {
    const h = testApp();
    const home = h.config.paths!.home;
    expect(home.startsWith(h.root)).toBe(true);
    expect(oneClickDeps(h.ctx).home).toBe(home);
    expect(oneClickDeps(h.ctx).home).not.toBe(os.homedir());
    const o = new OneClick({ dataDir: h.config.dataDir, steps: standIn().steps, deps: () => ({ ...oneClickDeps(h.ctx), hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }) }) });
    runs.push(o);
    expect((await o.report()).plan.folders.base).toBe(path.join(home, 'Lattice Aspect'));
    // the per-user paths take the home they are given; without one, the operating system's (which follows USERPROFILE)
    expect(userPaths({ appRoot: h.root, env: {}, home: path.join(h.root, 'someone') }).home).toBe(path.join(h.root, 'someone'));
    expect(userPaths({ appRoot: h.root, env: {} }).home).toBe(path.resolve(os.homedir()));
  });
});

describe('the routes', () => {
  it('the plan reads state only; every change holds the page key, the approval token and the Origin; start and retry wait while paused', async () => {
    const h = testApp(), home = tmp();
    const s = standIn();
    h.ctx.localOneClick = new OneClick({ dataDir: h.config.dataDir, steps: s.steps, deps: () => ({ ...oneClickDeps(h.ctx), home, hardware: () => NV16, catalog: () => localCatalog(h.ctx).report(NV16), drive: async () => ({ freeBytes: 500 * GIB, totalBytes: 1000 * GIB }) }) });
    runs.push(h.ctx.localOneClick);
    const owner = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    for (const headers of [{ ...owner, ...NO_PAGE_KEY }, { origin: 'http://127.0.0.1:4871' }, { 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }]) {
      expect((await call(h.app, 'POST', '/api/local/oneclick/start', {}, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/oneclick/retry', {}, headers)).status).toBe(403);
      expect((await call(h.app, 'POST', '/api/local/oneclick/cancel', {}, headers)).status).toBe(403);
    }
    expect((await call(h.app, 'GET', '/api/local/oneclick', undefined, NO_PAGE_KEY)).status).toBe(403);
    const got = await call(h.app, 'GET', '/api/local/oneclick');
    expect(got.status).toBe(200);
    // the 16 GiB 4080 SUPER's pick (2026-11-22): the 4B at 131,072, measured on this card; the 4B at 262,144 and the 9B at
    // 131,072 and longer spilled over this card when measured, so they are ruled out (shared/local-oneclick.test.ts)
    expect(got.json).toMatchObject({ run: null, plan: { state: 'offer', model: { id: 'qwen35-4b-q4km', window: 131072, phrase: 'measured on this card' }, folders: { base: path.join(home, 'Lattice Aspect') } } });
    expect(got.json.plan).not.toHaveProperty('blocked');
    expect((await call(h.app, 'GET', '/api/local/oneclick?folder=relative')).json.folderProblem).toBe('relative is not a full path on one of this PC\'s drives, such as D:\\Lattice Aspect.');
    expect((await call(h.app, 'GET', `/api/local/oneclick?folder=${encodeURIComponent('E:\\AI')}&model=qwen35-9b-q4km`)).json.plan).toMatchObject({ model: { id: 'qwen35-9b-q4km', picked: 'yours' }, folders: { models: 'E:\\AI\\models' } });
    // the window chosen on the card is asked in the query; one that is not a whole number of tokens is not taken
    expect((await call(h.app, 'GET', '/api/local/oneclick?model=gpt-oss-20b-q4km&window=32768')).json.plan.model).toMatchObject({ window: 32768, windowDefault: 65536 });
    expect((await call(h.app, 'GET', '/api/local/oneclick?model=gpt-oss-20b-q4km&window=lots')).json.plan.model).toMatchObject({ window: 65536 });
    expect(s.calls).toEqual([]);
    expect(fs.readdirSync(home)).toEqual([]);
    // paused: the press and Try again are refused, and nothing runs
    await h.ctx.pause.setLevel('hold', 'test');
    expect((await call(h.app, 'POST', '/api/local/oneclick/start', {}, owner)).json).toMatchObject({ code: 'PAUSED' });
    expect((await call(h.app, 'POST', '/api/local/oneclick/retry', {}, owner)).json).toMatchObject({ code: 'PAUSED' });
    expect((await call(h.app, 'POST', '/api/local/oneclick/cancel', {}, owner)).json).toMatchObject({ code: 'CONFLICT' });
    await h.ctx.pause.setLevel('off', 'test');
    expect((await call(h.app, 'POST', '/api/local/oneclick/start', { folder: 'relative' }, owner)).json).toMatchObject({ code: 'BAD_REQUEST' });
    expect((await call(h.app, 'POST', '/api/local/oneclick/start', { model: 7 }, owner)).json).toMatchObject({ code: 'BAD_REQUEST' });
    expect((await call(h.app, 'POST', '/api/local/oneclick/start', { window: 'lots' }, owner)).json).toMatchObject({ code: 'BAD_REQUEST' });
    expect((await call(h.app, 'POST', '/api/local/oneclick/start', { another: 'yes' }, owner)).json).toMatchObject({ code: 'BAD_REQUEST' });
    const started = await call(h.app, 'POST', '/api/local/oneclick/start', { window: 65536 }, owner);
    // the window chosen goes into the run, which the profile step saves (checked against the file's header there)
    expect(started.json).toMatchObject({ state: 'running', model: { id: 'qwen35-4b-q4km', name: 'Qwen3.5 4B' }, window: 65536, folders: { models: path.join(home, 'Lattice Aspect', 'models'), engines: path.join(home, 'Lattice Aspect', 'engines') } });
    await h.ctx.localOneClick.settled();
    expect(s.calls).toEqual([...ONECLICK_STEPS]);
    expect(s.seen.profile!.run.window).toBe(65536);
    expect((await call(h.app, 'GET', '/api/local/oneclick')).json.run).toMatchObject({ state: 'done', window: 65536 });
    expect((await call(h.app, 'POST', '/api/local/oneclick/retry', {}, owner)).json).toMatchObject({ code: 'CONFLICT' });
  });

  it('with the module off the routes say so', async () => {
    const h = testApp({ modulesOff: ['local-models'] });
    expect(h.ctx.localOneClick).toBeUndefined();
    expect((await call(h.app, 'GET', '/api/local/oneclick')).json).toMatchObject({ code: 'MODULE_OFF' });
  });
});
