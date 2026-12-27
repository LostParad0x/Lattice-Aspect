import { describe, expect, it } from 'vitest';
import type { HardwareProfile } from './local-hardware';
import type { DetectionReport } from './local-backends';
import type { EngineInstall, EngineRowView, EnginesReport, InstallView } from './local-engines';
import type { GgufFacts, LibraryModel, LibraryReport, SetView } from './local-models';
import type { LaunchProfile, LlamaCapabilities, ProfilesReport, ProfileView } from './local-profiles';
import type { CatalogReport } from './local-catalog';
import { agentTarget, engineChoices, freePort, holdsMtp, serverDraft, setupSteps, windowChoices, windowLadder, type SetupState } from './local-setup';
import { DEFAULT_SLOTS, fitCards } from './local-hardware';
import type { CatalogProfile, Judged } from './local-catalog';

/**
 * Set up a local model (cockpit plan C7, 2026-11-22): setupSteps over a table of states, each written here as the reports
 * the tabs load. Nothing is fetched and nothing runs.
 */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const AT = '2026-11-22T10:00:00.000Z';
const card = (id: string, name: string, vendor: 'amd' | 'nvidia', total: number, free: number, integrated = false) => ({
  id, name, vendor, vendorId: null, deviceId: null, driver: null, integrated: { value: integrated, source: 'vulkaninfo' as const },
  dedicatedTotalBytes: { value: total, source: 'dxgi-registry' as const }, dedicatedUsedBytes: { value: total - free, source: 'gpu-counters' as const }, dedicatedFreeBytes: { value: free, source: 'gpu-counters' as const },
});
const hw = (gpus = [card('r', 'AMD Radeon AI PRO R9700', 'amd', 31.72 * GIB, 31.7 * GIB), card('n', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', 16 * GIB, 11.5 * GIB), card('i', 'AMD Radeon(TM) Graphics', 'amd', 2 * GIB, 2 * GIB, true)]): HardwareProfile => ({
  at: AT, tookMs: 10, platform: 'win32', gpus, left: [], memory: { totalBytes: { value: 61.5 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [],
});

const VULKAN_BIN = 'D:\\Engines\\llama-cpp-vulkan\\b12628\\llama-server.exe';
const WINGET_BIN = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\llama-server.exe';
const install = (engine: string, route: EngineInstall['route'], tag: string, at = AT): EngineInstall => ({ engine, name: engine, kind: 'llama-cpp', route, tag, dir: `D:\\Engines\\${engine}\\${tag}`, binary: `D:\\Engines\\${engine}\\${tag}\\llama-server.exe`, files: 40, bytes: 90 * MIB, installedAt: at, assets: [] });
const row = (id: string, route: EngineRowView['route'], applies: boolean | null, installs: EngineInstall[] = []): EngineRowView => ({
  id, name: id, origin: 'shipped', from: 'shipped', kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', verdict: { applies, why: applies ? 'Needs no particular hardware.' : 'Not for this PC.' }, route, source: 'github-release', repo: 'ggml-org/llama.cpp', installable: { ok: true }, installs,
});
const engines = (over: Partial<EnginesReport> = {}, rows: EngineRowView[] = [row('llama-cpp-vulkan', 'vulkan', true), row('llama-cpp-cuda', 'cuda', false)]): EnginesReport => ({
  folder: { path: 'D:\\Engines', freeBytes: 500 * GIB, totalBytes: 1000 * GIB }, engines: rows, detected: [], install: null, catalogFolder: 'D:\\Data\\local-catalog', problems: [], hardwareAt: AT, detectedAt: AT, ...over,
});
const detection = (where: string[] = [], managed: Array<{ path: string; label: string }> = [], ports: DetectionReport['backends'][number]['ports'] = []): DetectionReport => ({
  at: AT, tookMs: 10, wsl: { present: false, distros: [] }, docker: { present: false, engineRunning: false, containers: [] }, configured: [], probed: [], notes: [],
  backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', role: 'first', installed: where.length > 0, where, running: false, processes: [], ports, install: { line: '', nativeWindows: true }, managed }],
});

const facts = (over: Partial<GgufFacts> = {}): GgufFacts => ({ version: 3, architecture: 'qwen3', name: null, sizeLabel: null, parameters: 8e9, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 40960, layers: 36, kvHeads: 8, keyLength: 128, valueLength: 128, tensorCount: 400, headerBytes: 1000, splitCount: null, kind: null, notes: [], ...over });
let n = 0;
const model = (fileName: string, bytes: number, over: Partial<LibraryModel> = {}, f: Partial<GgufFacts> = {}): LibraryModel => ({
  id: `m${++n}`, folder: 'D:\\Models', path: `D:\\Models\\${fileName}`, relative: fileName, fileName, format: 'gguf', role: 'model', bytes, parts: { found: 1, expected: null }, modifiedAt: AT,
  header: { state: 'read', facts: facts(f), readBytes: 1000 }, usedBy: [], ...over,
});
const projector = (fileName: string, folder = 'D:\\Models') => model(fileName, 600 * MIB, { role: 'projector', path: `${folder}\\${fileName}`, folder });
const library = (models: LibraryModel[] = [], over: Partial<LibraryReport> = {}): LibraryReport => ({
  at: AT, tookMs: 5, folders: [{ path: 'D:\\Models', state: 'ok', modelCount: models.length, modelBytes: 0, folderBytes: 0, fileCount: models.length, drive: { freeBytes: 400 * GIB, totalBytes: 1000 * GIB }, partials: [] }], models, download: null, notes: [], set: null, ...over,
});
const QWEN = model('Qwen3-8B-Q4_K_M.gguf', 5 * GIB, {}, { name: 'Qwen3 8B' });
const BIG = model('Huge-400B-Q4_K_M.gguf', 220 * GIB, {}, { name: 'Huge 400B', parameters: 4e11, contextLength: 131072 });
const lp = (over: Partial<LaunchProfile> = {}): LaunchProfile => ({ id: 'abc12345', name: 'Qwen3 8B', backend: 'llama-cpp', executable: VULKAN_BIN, model: QWEN.path, port: 9931, contextTokens: 32768, extraArgs: [], leaveRunning: false, startTimeoutSec: 180, ...over });
const view = (state: ProfileView['state'], over: Partial<ProfileView> = {}, p: Partial<LaunchProfile> = {}): ProfileView => ({ profile: lp(p), backendLabel: 'llama.cpp server', startable: true, command: { command: VULKAN_BIN, args: [], env: {}, line: 'llama-server.exe -m …' }, state, ...over });
const profiles = (list: ProfileView[] = []): ProfilesReport => ({ profiles: list, backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 }] });
const caps = (specTypes: string[] = ['none', 'draft-simple', 'draft-mtp']): LlamaCapabilities => ({ flags: ['--spec-type', '--mmproj', '--alias'], specTypes, kvTypes: [], loadModes: [], flashAttention: true, at: AT });

/** Every report read: a Vulkan build installed, the library with one model that fits, no profile yet. */
const ready = (over: Partial<SetupState> = {}): SetupState => ({
  hardware: hw(), engines: engines({}, [row('llama-cpp-vulkan', 'vulkan', true, [install('llama-cpp-vulkan', 'vulkan', 'b12628')]), row('llama-cpp-cuda', 'cuda', false)]), detection: detection([WINGET_BIN], [{ path: VULKAN_BIN, label: 'x' }]),
  library: library([QWEN]), profiles: profiles(), ...over,
});
const states = (s: SetupState) => setupSteps(s).steps.map((x) => `${x.id}:${x.state}`).join(' ');

describe('the five steps, from nothing to a server', () => {
  it('nothing read yet: This PC is being read, every other step waits for it', () => {
    const p = setupSteps({});
    expect(states({})).toBe('pc:waiting engine:later model:later server:later agent:later');
    expect(p.current).toBe('pc');
    expect(p.steps.map((s) => s.title)).toEqual(['This PC', 'An engine', 'A model', 'A server', 'An agent']);
  });

  it('a reading that failed asks for Read this PC; no reading at all says what reading does', () => {
    expect(setupSteps({ hardware: null, hardwareError: 'nvidia-smi timed out' }).steps[0]).toMatchObject({ state: 'next', says: 'The hardware could not be read: nvidia-smi timed out Press Read this PC to try again.' });
    expect(setupSteps({ hardware: null }).steps[0]!.says).toMatch(/^This PC has not been read yet\. Press Read this PC/);
  });

  it('hardware only: the cards that count with their memory and the RAM, integrated graphics left out; the engine is next', () => {
    const p = setupSteps({ hardware: hw() });
    expect(p.steps[0]).toMatchObject({ state: 'done', says: 'AMD Radeon AI PRO R9700 · 31.7 GiB, 31.7 GiB free; NVIDIA GeForce RTX 4080 SUPER · 16.0 GiB, 11.5 GiB free; RAM 30.0 GiB free of 61.5 GiB' });
    expect(p.steps[1]).toMatchObject({ state: 'waiting', says: 'Looking for a llama.cpp server on this PC…' });
    expect(p.current).toBe('engine');
    expect(p.engineWhy).toBe('No llama.cpp server is on this PC yet, so the walk suggests the Vulkan build: it runs AMD, NVIDIA and Intel cards with nothing else installed.');
  });

  it('every step done but the agent, which is never claimed: it is the one to do now', () => {
    const s = ready({ profiles: profiles([view('running', { servedWindow: 32768, endpointId: 'profile-abc12345' })]) });
    expect(states(s)).toBe('pc:done engine:done model:done server:done agent:next');
    const p = setupSteps(s);
    expect(p.steps[3]!.says).toBe('Qwen3 8B is running on 127.0.0.1:9931, serving a 32,768 tokens window.');
    expect(p.steps[4]!.says).toMatch(/^Start a Local agent on this server: New agent opens with it chosen, and nothing starts until you click Start there\./);
    expect(p.summary).toEqual({ server: 'Qwen3 8B', model: 'Qwen3 8B', running: true });
  });
});

describe('step 2: which engine, and why', () => {
  it('an installed build and a detected one: the build Lattice Aspect installed is used, the detected one named among the others', () => {
    const p = setupSteps(ready());
    expect(p.engine).toMatchObject({ program: VULKAN_BIN, source: 'installed', route: 'vulkan', label: 'llama.cpp b12628 (Vulkan), installed by Lattice Aspect' });
    expect(p.otherEngines.map((e) => e.program)).toEqual([WINGET_BIN]);
    expect(p.steps[1]).toMatchObject({ state: 'done', says: 'llama.cpp b12628 (Vulkan), installed by Lattice Aspect, and 1 more on this PC.' });
    expect(p.engineWhy).toBe('The walk uses llama.cpp b12628 (Vulkan), installed by Lattice Aspect: the Vulkan build runs AMD, NVIDIA and Intel cards with nothing else installed.');
  });

  it('a build whose engine does not apply to this PC is never used; Vulkan comes before another build that applies', () => {
    const rows = [row('llama-cpp-cuda', 'cuda', true, [install('llama-cpp-cuda', 'cuda', 'b9', '2026-11-22T12:00:00.000Z')]), row('llama-cpp-rocm', 'rocm', false, [install('llama-cpp-rocm', 'rocm', 'b9')]), row('llama-cpp-vulkan', 'vulkan', true, [install('llama-cpp-vulkan', 'vulkan', 'b8')])];
    const list = engineChoices(engines({}, rows), detection());
    expect(list.map((e) => e.route)).toEqual(['vulkan', 'cuda']);
    // the managed copy of an installed build in detection is not listed twice
    expect(engineChoices(engines({}, rows), detection([], [{ path: 'D:\\Engines\\llama-cpp-vulkan\\b8\\llama-server.exe', label: 'x' }]))).toHaveLength(2);
  });

  it('only a detected one (the winget package): it is used, and the line says why', () => {
    const p = setupSteps(ready({ engines: engines() }));
    expect(p.engine).toMatchObject({ program: WINGET_BIN, source: 'detected' });
    expect(p.engineWhy).toBe(`The walk uses the llama.cpp server found at ${WINGET_BIN}: no build Lattice Aspect installed applies to this PC.`);
  });

  it('no engine: with no engines folder it says to choose one first, with one only Check and Install', () => {
    const none = { hardware: hw(), detection: detection(), library: library(), profiles: profiles() };
    expect(setupSteps({ ...none, engines: engines({ folder: null }) }).steps[1]).toMatchObject({ state: 'next', says: 'No llama.cpp server is on this PC. Choose a folder for engines, then Check for the newest Vulkan build and Install it.' });
    expect(setupSteps({ ...none, engines: engines() }).steps[1]).toMatchObject({ state: 'next', says: 'No llama.cpp server is on this PC. Check for the newest Vulkan build, then Install it.' });
    expect(states({ ...none, engines: engines() })).toBe('pc:done engine:next model:later server:later agent:later');
  });

  it('an install running: the step waits, and the later steps wait for it', () => {
    const running: InstallView = { id: 'i1', engine: 'llama-cpp-vulkan', engineName: 'llama.cpp server (Vulkan)', state: 'running', step: 'download', steps: [], tag: 'b12628', files: [], download: null, startedAt: AT };
    const s = { hardware: hw(), engines: engines({ install: running }), detection: detection(), library: library(), profiles: profiles() };
    expect(setupSteps(s).steps[1]).toMatchObject({ state: 'waiting', says: 'Installing llama.cpp server (Vulkan) b12628: it shows each step below.' });
    expect(states(s)).toBe('pc:done engine:waiting model:later server:later agent:later');
  });
});

describe('step 3: a model', () => {
  it('an empty library with no folder asks for one; with a folder it offers fetching', () => {
    expect(setupSteps(ready({ library: library([], { folders: [] }) })).steps[2]).toMatchObject({ state: 'next', says: 'The model library has no folder yet. Add one: an empty folder for downloads, or the folder where your model files are.' });
    expect(setupSteps(ready({ library: library([]) })).steps[2]).toMatchObject({ state: 'next', says: 'The library holds no GGUF model yet. Fetch one below.' });
  });

  it('a set downloading: the step waits', () => {
    const set: SetView = { id: 's1', state: 'running', repo: 'unsloth/x', revision: 'a'.repeat(40), from: "Hugging Face's file list", folder: 'D:\\Models', dir: 'D:\\Models\\unsloth--x', files: [], current: 0, totalBytes: GIB, doneBytes: 0, startedAt: AT };
    expect(setupSteps(ready({ library: library([], { set }) })).steps[2]).toMatchObject({ state: 'waiting', says: 'A model is downloading: its progress is below.' });
  });

  it('one model that fits is preselected and the step is done; one that does not fit is not chosen', () => {
    const fits = setupSteps(ready());
    expect(fits.model?.id).toBe(QWEN.id);
    expect(fits.steps[2]!.state).toBe('done');
    expect(fits.steps[2]!.says).toMatch(/^Qwen3 8B · 5\.0 GiB · Likely to fit on AMD Radeon AI PRO R9700/);
    const big = setupSteps(ready({ library: library([BIG]) }));
    expect(big.model).toBeNull();
    expect(big.steps[2]).toMatchObject({ state: 'next', says: 'The model in the library is unlikely to fit a card. Fetch one that fits below, or set one up anyway on the Servers tab.' });
    expect(big.models[0]!.fitsCard).toBe(false);
  });

  it('several models that fit: none is chosen until the owner picks; projectors and part files are not models', () => {
    const other = model('Gemma-4B-Q4_K_M.gguf', 3 * GIB, {}, { name: 'Gemma 4B' });
    const part = model('Split-00001-of-00002.gguf', 4 * GIB, { parts: { found: 1, expected: 2 } });
    const s = ready({ library: library([QWEN, other, BIG, part, projector('mmproj-x.gguf')]) });
    const p = setupSteps(s);
    expect(p.model).toBeNull();
    expect(p.models.map((m) => [m.name, m.fitsCard])).toEqual([['Qwen3 8B', true], ['Gemma 4B', true], ['Huge 400B', false]]);
    expect(p.steps[2]).toMatchObject({ state: 'next', says: '2 models in the library fit a card: pick the one the server will run.' });
    expect(p.steps[3]!.state).toBe('later');
    expect(setupSteps({ ...s, chosenModel: other.id }).model?.id).toBe(other.id);
  });

  it('a model a profile already runs is the one used, whether it was set up here or on the Servers tab', () => {
    const other = model('Gemma-4B-Q4_K_M.gguf', 3 * GIB, {}, { name: 'Gemma 4B' });
    const p = setupSteps(ready({ library: library([QWEN, other]), profiles: profiles([view('running', {}, { model: other.path, name: 'Gemma' })]) }));
    expect(p.model?.id).toBe(other.id);
    expect(p.profile?.profile.name).toBe('Gemma');
  });

  it('catalog models are suggested only when fetchable, with a profile that applies, and fitting a card', () => {
    const sha = 'b'.repeat(64);
    const profile = (id: string, model: string, applies: boolean | null = true) => ({ id, name: id, engine: 'llama-cpp-vulkan', model, settings: { contextTokens: 32768 }, origin: 'user', from: 'mine.json', measured: { on: 'x', at: '2026-11-22', by: 'y', build: 'z', card: { vendor: 'amd', deviceId: '7551' }, speeds: [{ promptTokens: 512, decodeTokPerSec: 100 }] }, verdict: { applies, why: '' } });
    const catalog = { catalog: { engines: [], profiles: [profile('p-small', 'small'), profile('p-nohash', 'nohash'), profile('p-huge', 'huge'), profile('p-ruled', 'ruled', false)], models: [
      { id: 'small', name: 'Small', kind: 'text', origin: 'user', from: 'mine.json', source: { kind: 'huggingface', repo: 'a/small', revision: 'c'.repeat(40) }, files: [{ path: 'small.gguf', role: 'model', bytes: 4 * GIB, sha256: sha }] },
      { id: 'nohash', name: 'No hash', kind: 'text', origin: 'user', from: 'mine.json', source: { kind: 'huggingface', repo: 'a/nohash', revision: 'c'.repeat(40) }, files: [{ path: 'n.gguf', role: 'model', bytes: 4 * GIB }] },
      { id: 'huge', name: 'Huge', kind: 'text', origin: 'user', from: 'mine.json', source: { kind: 'huggingface', repo: 'a/huge', revision: 'c'.repeat(40) }, files: [{ path: 'h.gguf', role: 'model', bytes: 300 * GIB, sha256: sha }] },
      { id: 'ruled', name: 'Ruled out', kind: 'text', origin: 'user', from: 'mine.json', source: { kind: 'huggingface', repo: 'a/ruled', revision: 'c'.repeat(40) }, files: [{ path: 'r.gguf', role: 'model', bytes: 2 * GIB, sha256: sha }] },
      { id: 'bare', name: 'No profile', kind: 'text', origin: 'user', from: 'mine.json', source: { kind: 'huggingface', repo: 'a/bare', revision: 'c'.repeat(40) }, files: [{ path: 'b.gguf', role: 'model', bytes: 2 * GIB, sha256: sha }] },
    ] }, problems: [], folder: '', files: [], hardwareAt: AT } as unknown as CatalogReport;
    const p = setupSteps(ready({ catalog }));
    expect(p.catalogModels.map((c) => [c.model.id, c.profile.id, c.best?.phrase, c.window])).toEqual([['small', 'p-small', 'measured on another card', 32768]]);
    // the stand-in's cards carry no PCI ids, so the run on an AMD card is another card of the same make, never this card
    expect(p.catalogMore).toBe(4);
  });
});

describe('step 4: defaults from the catalog\'s measured profile (starter models)', () => {
  const sha = 'b'.repeat(64);
  const QWEN4 = model('Qwen3.5-4B-Q4_K_M.gguf', 2740937888, {}, { name: 'Qwen3.5 4B', contextLength: 262144 });
  const MTP = model('Big-MTP.gguf', 20 * GIB, {}, { name: 'Big MTP' });
  const catalog = (settings: object, over: object = {}) => ({ catalog: { engines: [], models: [
    { id: 'q4', name: 'Qwen3.5 4B', kind: 'text', origin: 'shipped', from: 'shipped', source: { kind: 'huggingface', repo: 'u/q', revision: 'c'.repeat(40) }, files: [{ path: 'Qwen3.5-4B-Q4_K_M.gguf', role: 'model', bytes: 2740937888, sha256: sha }] },
    { id: 'big', name: 'Big', kind: 'text', origin: 'shipped', from: 'shipped', source: { kind: 'huggingface', repo: 'u/b', revision: 'c'.repeat(40) }, files: [{ path: 'Big-MTP.gguf', role: 'model', bytes: 20 * GIB, sha256: sha }] },
  ], profiles: [
    { id: 'q4-32k', name: 'Qwen3.5 4B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'q4', settings: { contextTokens: 32768, gpuLayers: 999 }, origin: 'shipped', from: 'shipped', measured: { on: 'x', at: '2026-11-22', by: 'y', build: 'z' }, verdict: { applies: true, why: '' }, ...over },
    { id: 'big-mtp', name: 'Big with MTP · 16,384 window', engine: 'llama-cpp-vulkan', model: 'big', settings, origin: 'shipped', from: 'shipped', measured: { on: 'x', at: '2026-11-22', by: 'y', build: 'z' }, verdict: { applies: true, why: '' } },
  ] }, problems: [], folder: '', files: [], hardwareAt: AT }) as unknown as CatalogReport;

  it('a library file that is a catalog model\'s: the window starts at the largest that fits, its profile\'s measured window offered and marked, not forced', () => {
    const p = setupSteps(ready({ library: library([QWEN4]), catalog: catalog({}), capabilities: caps() }));
    // 144 KiB of KV a token from the header: 131,072 tokens is 18 GiB beside 2.6 GiB of weights on the 31.7 GiB card; 262,144 is not
    expect(p.draft).toMatchObject({ contextTokens: 131072, fromCatalog: { profile: 'Qwen3.5 4B · 32,768 window', note: 'From the catalog\'s measured profile' }, input: { contextTokens: 131072 } });
    expect(p.draft!.windows.find((w) => w.tokens === 32768)).toMatchObject({ measured: { profile: 'Qwen3.5 4B · 32,768 window', here: false }, short: true });
    expect(p.draft!.windows.map((w) => w.tokens)).toEqual([262144, 131072, 65536, 32768, 16384, 8192, 4096]);
    expect(p.draft!.mtp).toMatchObject({ offered: false, on: false });
    // the same file under another size is not that model: no defaults from the catalog
    const other = model('Qwen3.5-4B-Q4_K_M.gguf', 3 * GIB, {}, { name: 'Qwen3.5 4B' });
    expect(setupSteps(ready({ library: library([other]), catalog: catalog({}) })).draft).not.toHaveProperty('fromCatalog');
    // a profile ruled out on this PC gives nothing
    expect(setupSteps(ready({ library: library([QWEN4]), catalog: catalog({}, { verdict: { applies: false, why: '' } }) })).draft).not.toHaveProperty('fromCatalog');
  });

  it('the speculative setting: MTP ticked when the profile uses it, left unticked (but offered) when it does not', () => {
    const on = setupSteps(ready({ library: library([MTP]), catalog: catalog({ contextTokens: 16384, speculative: { method: 'mtp' } }), capabilities: caps() })).draft!;
    // the window is the largest that fits (the model's own 40,960), not the profile's 16,384, which stays in the list, marked
    expect(on).toMatchObject({ contextTokens: 40960, mtp: { offered: true, on: true }, input: { speculative: { method: 'draft-mtp' } } });
    expect(on.windows.find((w) => w.tokens === 16384)).toMatchObject({ measured: { profile: 'Big with MTP · 16,384 window' } });
    expect(on.mtp.why).toMatch(/the catalog's measured profile uses it/);
    const off = setupSteps(ready({ library: library([MTP]), catalog: catalog({ contextTokens: 16384 }), capabilities: caps() })).draft!;
    expect(off.mtp).toMatchObject({ offered: true, on: false });
    expect(off.mtp.why).toMatch(/runs without it/);
    expect(off.input).not.toHaveProperty('speculative');
  });
});

describe('step 4: a server', () => {
  it('no profile: the short form, filled from what is true (name, the first free port, every layer, the command)', () => {
    const p = setupSteps(ready());
    expect(p.steps[3]).toMatchObject({ state: 'next', says: 'Check the settings below, then Save this profile, then Start.' });
    expect(p.draft).toMatchObject({ name: 'Qwen3 8B', port: 9931, input: { backend: 'llama-cpp', executable: VULKAN_BIN, model: QWEN.path, gpuLayers: 999, port: 9931 } });
    expect(p.draft!.command).toContain(`-m ${QWEN.path} --host 127.0.0.1 --port 9931 -c`);
    expect(p.draft!.command).toContain('-ngl 999 --alias qwen3-8b');
  });

  it('a profile present but stopped: Start; starting waits; failed says so; running and linked are done', () => {
    expect(setupSteps(ready({ profiles: profiles([view('stopped')]) })).steps[3]).toMatchObject({ state: 'next', says: 'Qwen3 8B is saved. Click Start: it runs the command shown.' });
    expect(setupSteps(ready({ profiles: profiles([view('starting')]) })).steps[3]).toMatchObject({ state: 'waiting', says: 'Qwen3 8B is starting.' });
    expect(setupSteps(ready({ profiles: profiles([view('failed', { lines: ['error: out of memory'] })]) })).steps[3]).toMatchObject({ state: 'next', says: "Qwen3 8B did not start: its log's last lines are below. Click Start to try again." });
    expect(setupSteps(ready({ profiles: profiles([view('linked')]) })).steps[3]).toMatchObject({ state: 'done', says: 'Qwen3 8B is answering on 127.0.0.1:9931.' });
    expect(states(ready({ profiles: profiles([view('starting')]) }))).toBe('pc:done engine:done model:done server:waiting agent:later');
    const stopped = setupSteps(ready({ profiles: profiles([view('stopped')]) }));
    expect(stopped.summary).toEqual({ server: 'Qwen3 8B', model: 'Qwen3 8B', running: false });
    expect(stopped.draft).toBeNull();
  });

  it('a profile with a program that is not a usable engine does not count', () => {
    const p = setupSteps(ready({ profiles: profiles([view('running', {}, { executable: 'E:\\old\\llama-server.exe' })]) }));
    expect(p.profile).toBeNull();
    expect(p.draft).not.toBeNull();
  });

  it('the port: the first from the default up that no profile uses and no server answers on', () => {
    expect(freePort(profiles(), detection())).toBe(9931);
    expect(freePort(profiles([view('stopped', {}, { model: 'D:\\other.gguf' })]), detection([], [], [{ host: '127.0.0.1', port: 9932, origin: 'native', models: [] }]))).toBe(9933);
  });

  it('the window across card sizes: the largest that fits with every layer on the card, never past the model\'s own', () => {
    const big = hw([card('r', 'AMD Radeon AI PRO R9700', 'amd', 32 * GIB, 31.7 * GIB)]);
    const small = hw([card('n', 'NVIDIA GeForce RTX 4060', 'nvidia', 8 * GIB, 7.5 * GIB)]);
    // KV per token: 36 layers × 8 heads × 256 × 2 bytes = 144 KiB; 5 GiB of weights and 1 GiB margin
    // 40,960 tokens (the model's own) is 5.6 GiB of KV cache: it fits on the 32 GiB card, so the model's own window is set
    expect(setupSteps(ready({ hardware: big })).draft!.contextTokens).toBe(40960);
    expect(setupSteps(ready({ hardware: small })).draft!.contextTokens).toBe(8192);
    const own = windowChoices(model('x.gguf', GIB, {}, { contextLength: 16384 }), GIB, { id: 'r', name: 'R', vendor: 'amd', totalBytes: 32 * GIB, freeBytes: 31 * GIB, integrated: false });
    expect(own.map((w) => w.tokens)).toEqual([16384, 8192, 4096]);
    // too big for any window: the smallest is set, and the note says none could be shown to fit
    // (a model that fits no card is not preselected, so it is picked here)
    const tiny = setupSteps(ready({ hardware: hw([card('n', 'Small card', 'nvidia', 6 * GIB, 5.5 * GIB)]), chosenModel: QWEN.id })).draft!;
    expect(tiny.contextTokens).toBe(4096);
    expect(tiny.windowNote).toMatch(/^No window could be shown to fit with every layer on the card, so the smallest, 4,096 tokens, is set\./);
    expect(setupSteps(ready({ hardware: big })).draft!.windowNote).toMatch(/^An estimate: Likely to fit on AMD Radeon AI PRO R9700/);
  });

  it('the card: left to the build until its device list is read, then the one with the most free memory the model fits', () => {
    const left = setupSteps(ready()).draft!;
    expect(left.devices).toBeUndefined();
    expect(left.cardNote).toMatch(/^Left to the build\. Discover devices lists the build's own devices/);
    expect(left.card).toBe('AMD Radeon AI PRO R9700');
    const devices = [{ id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER', totalMiB: 16376, freeMiB: 15000 }, { id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700', totalMiB: 32624, freeMiB: 31707 }, { id: 'Vulkan2', name: 'AMD Radeon(TM) Graphics', totalMiB: 40000, freeMiB: 40000 }];
    const read = setupSteps(ready({ devices })).draft!;
    expect(read.devices).toBe('Vulkan1');
    expect(read.input.devices).toBe('Vulkan1');
    expect(read.cardNote).toBe('Vulkan1 · AMD Radeon AI PRO R9700: the card with the most free memory that the model fits.');
    expect(read.command).toContain('--device Vulkan1');
  });

  it('MTP: offered only when the build lists draft-mtp and the file says it holds an MTP head', () => {
    const mtp = model('Qwen3.8-27B-Q6_K-MTP.gguf', 21 * GIB, {}, { name: 'Qwen 27B MTP', contextLength: 262144, layers: 64, kvHeads: 4, keyLength: 256, valueLength: 256 });
    const on = setupSteps(ready({ library: library([mtp]), capabilities: caps() })).draft!;
    expect(on.mtp).toEqual({ offered: true, on: true, why: 'MTP is on: the build lists draft-mtp and the file says it holds an MTP head.' });
    expect(on.input.speculative).toEqual({ method: 'draft-mtp' });
    expect(on.command).toContain('--spec-type draft-mtp');
    expect(setupSteps(ready({ library: library([mtp]) })).draft!.mtp).toEqual({ offered: false, on: false, why: 'Speculative decoding is off: what this build can do has not been read yet.' });
    expect(setupSteps(ready({ library: library([mtp]), capabilities: caps(['none', 'draft-simple']) })).draft!.mtp.why).toBe('Speculative decoding is off: this build does not list draft-mtp.');
    const plain = setupSteps(ready({ capabilities: caps() })).draft!;
    expect(plain.mtp.why).toBe("Speculative decoding is off: neither the file's name nor its header says it holds an MTP head.");
    expect(plain.input.speculative).toBeUndefined();
    // the header's nextn_predict_layers says so too
    expect(holdsMtp(model('plain.gguf', GIB, {}, { mtpLayers: 1 }))).toBe(true);
    expect(holdsMtp(model('smtpserver.gguf', GIB))).toBe(false);
  });

  it('the vision projector: the one beside the model is used; none, or several, are said', () => {
    const one = setupSteps(ready({ library: library([QWEN, projector('mmproj-Qwen3-8B-F16.gguf')]) })).draft!;
    expect(one.projector).toBe('D:\\Models\\mmproj-Qwen3-8B-F16.gguf');
    expect(one.projectorNote).toBe('Vision projector: mmproj-Qwen3-8B-F16.gguf, the one beside the model, so image input is on.');
    expect(one.command).toContain('--mmproj D:\\Models\\mmproj-Qwen3-8B-F16.gguf');
    const none = setupSteps(ready({ library: library([QWEN, projector('mmproj-elsewhere.gguf', 'E:\\Other')]) })).draft!;
    expect(none.projector).toBeUndefined();
    expect(none.projectorNote).toBe('No vision projector is beside the model, so image input stays off.');
    const two = setupSteps(ready({ library: library([QWEN, projector('mmproj-a.gguf'), projector('mmproj-b.gguf')]) })).draft!;
    expect(two.projector).toBeUndefined();
    expect(two.projectorNote).toBe('2 vision projectors are beside the model, so none is chosen: pick one under Change more settings.');
  });
});

describe('step 5: an agent', () => {
  it('New agent is opened on the profile\'s endpoint with the model\'s name on the server', () => {
    expect(agentTarget(view('running', { endpointId: 'profile-abc12345' }))).toEqual({ endpoint: 'profile-abc12345', model: 'qwen3-8b' });
    expect(agentTarget(view('linked', {}, { alias: 'my-model' }))).toEqual({ endpoint: 'profile-abc12345', model: 'my-model' });
    expect(setupSteps(ready()).steps[4]).toMatchObject({ state: 'later', says: 'Once the server answers, a Local agent can be started on it.' });
  });
});

describe('N1 & N2: measured holds win at the edge, spills respect free memory, and header-only drafts carry explicit slots', () => {
  const LLAMA8B_BYTES = 4920739200;
  const LLAMA8B_SHA = 'b3bdbf23b47d7e6bb791c99b206deb169cd5a96362a9e3399028df2faacdc506';
  const LLAMA8B_FACTS: GgufFacts = {
    version: 3, architecture: 'llama', name: 'Llama 3.1 8B', sizeLabel: '8B', parameters: 8e9,
    quantization: 'Q4_K_M', quantSource: 'header', contextLength: 131072,
    layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, tensorCount: 291, headerBytes: 4096, splitCount: null, kind: 'model', notes: [],
  };
  const rtx4080 = (freeGiB: number): HardwareProfile => ({
    at: AT, tookMs: 1, platform: 'win32',
    gpus: [{
      id: 'nv-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: '621.24',
      integrated: { value: false, source: 'vulkaninfo' },
      drivesDisplay: { value: true, source: 'display-config' },
      dedicatedTotalBytes: { value: 16376 * MIB, source: 'nvidia-smi' },
      dedicatedUsedBytes: { value: 16376 * MIB - Math.round(freeGiB * GIB), source: 'nvidia-smi' },
      dedicatedFreeBytes: { value: Math.round(freeGiB * GIB), source: 'nvidia-smi' },
    }],
    left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 32 * GIB, source: 'node-os' } },
    routes: [{ name: 'Vulkan', state: 'available', evidence: 'vulkan-1.dll', source: 'system32' }], sources: [], notes: [],
  });

  it('M1/N1/L9/L14: measured 4080 runs stay card-specific facts (hold at 32K, spill at 48K/64K/128K) beside the 2.2 GiB kept back', () => {
    // 11.263 GiB is the A3-llama31-8b-32k desktop expressed in nvidia-smi memory.free units (16,376 - 331 - 4,512 = 11,533 MiB)
    const hwMeasured = rtx4080(11.263);
    const cardMeasured = fitCards(hwMeasured)[0]!;
    const ladder = windowLadder({ bytes: LLAMA8B_BYTES, facts: LLAMA8B_FACTS, card: cardMeasured, hw: hwMeasured, file: { bytes: LLAMA8B_BYTES, sha256: LLAMA8B_SHA }, flashAttention: 'on', wide: true });
    expect(ladder.chosen).toBe(32768);
    expect(ladder.fits).toBe(true);
    const w32 = ladder.options.find((o) => o.tokens === 32768)!;
    expect(w32).toMatchObject({ fits: true, basis: 'measured', measured: { here: true }, requiresFlashAttention: 'on' });
    expect(w32.fit.headline).toMatch(/Measured to fit on NVIDIA GeForce RTX 4080 SUPER at 32,768 tokens/);
    const w64 = ladder.options.find((o) => o.tokens === 65536)!;
    expect(w64.fits).toBe(false);
    // the shortest spill on this card at or under 65,536 now answers: A3d-llama31-8b-48k (49,152 tokens, one-monitor desktop)
    expect(w64.spilled?.tokens).toBe(49152);

    // Without hash or with FA unset/auto: Llama 3.1 8B 32K still fits by estimate alone (8.58 + 0.06 window term + 1.0
    // margin + 1.2 display reserve = 10.85 <= 11.263), but is NOT labelled "measured" (strict L14 matching)
    expect(windowLadder({ bytes: LLAMA8B_BYTES, facts: LLAMA8B_FACTS, card: cardMeasured, hw: hwMeasured, file: { bytes: LLAMA8B_BYTES, sha256: LLAMA8B_SHA } }).options.find((o) => o.tokens === 32768)).toMatchObject({ fits: true, basis: 'estimate' });
    expect(windowLadder({ bytes: LLAMA8B_BYTES, facts: LLAMA8B_FACTS, card: cardMeasured, hw: hwMeasured, file: { bytes: LLAMA8B_BYTES, sha256: LLAMA8B_SHA }, flashAttention: 'auto' }).options.find((o) => o.tokens === 32768)).toMatchObject({ fits: true, basis: 'estimate' });
    expect(windowLadder({ bytes: LLAMA8B_BYTES, facts: LLAMA8B_FACTS, card: cardMeasured, hw: hwMeasured, file: { bytes: LLAMA8B_BYTES, sha256: '0'.repeat(64) }, flashAttention: 'on' }).options.find((o) => o.tokens === 32768)).toMatchObject({ fits: true, basis: 'estimate' });
    expect(windowLadder({ bytes: LLAMA8B_BYTES, facts: LLAMA8B_FACTS, card: cardMeasured, hw: hwMeasured, file: { bytes: LLAMA8B_BYTES, sha256: LLAMA8B_SHA }, backend: 'cuda', flashAttention: 'on' }).options.find((o) => o.tokens === 32768)).toMatchObject({ fits: true, basis: 'estimate' });

    // Measured spill protects the 4080 SUPER on Qwen3.5 9B @ 128K (A3-q35-9b-128k)
    const q9Bytes = 5680522464;
    const q9Sha = '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8';
    const q9Facts: GgufFacts = { ...LLAMA8B_FACTS, architecture: 'qwen35', name: 'Qwen3.5 9B', contextLength: 262144, kvHeads: 1, keyLength: 256, valueLength: 256, hybrid: true };
    const q9On4080 = windowLadder({ bytes: q9Bytes, facts: q9Facts, card: cardMeasured, hw: hwMeasured, file: { bytes: q9Bytes, sha256: q9Sha }, flashAttention: 'on', slots: 1 });
    expect(q9On4080.options.find((o) => o.tokens === 131072)).toMatchObject({ fits: false, spilled: { tokens: 131072 } });
    expect(q9On4080.chosen).toBe(65536);

    // L9: A3-llama31-8b-64k spilled +4,211 MiB at 11.245 GiB free (clears at 15.357 GiB) and A3c-llama31-8b-64k +4,162 MiB at
    // 12.72 GiB free (clears at 16.78 GiB, more than this 15.99 GiB card has) -> blocks at 14.0 GiB and at 15.9 GiB
    const hw14 = rtx4080(14.0);
    expect(windowLadder({ bytes: LLAMA8B_BYTES, facts: LLAMA8B_FACTS, card: fitCards(hw14)[0]!, hw: hw14, file: { bytes: LLAMA8B_BYTES, sha256: LLAMA8B_SHA }, flashAttention: 'on' }).options.find((o) => o.tokens === 65536)!.spilled).toBeDefined();
    const hwFull = rtx4080(15.9);
    expect(windowLadder({ bytes: LLAMA8B_BYTES, facts: LLAMA8B_FACTS, card: fitCards(hwFull)[0]!, hw: hwFull, file: { bytes: LLAMA8B_BYTES, sha256: LLAMA8B_SHA }, flashAttention: 'on' }).options.find((o) => o.tokens === 65536)!.spilled).toBeDefined();
  });

  it('N1: a catalog MeasuredRun with freeGiB recorded wins over the 0.5 GiB margin when currentFree >= freeGiB - 0.1 GiB', () => {
    const r9700Hw: HardwareProfile = {
      at: AT, tookMs: 1, platform: 'win32',
      gpus: [{
        id: 'amd-7551', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vendorId: '1002', deviceId: '7551', driver: null,
        integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: false, source: 'display-config' },
        dedicatedTotalBytes: { value: Math.round(31.86 * GIB), source: 'dxgi-registry' },
        dedicatedUsedBytes: { value: Math.round(0.59 * GIB), source: 'gpu-counters' },
        dedicatedFreeBytes: { value: Math.round(31.27 * GIB), source: 'gpu-counters' },
      }],
      left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } },
      routes: [], sources: [], notes: [],
    };
    const mkProfile = (freeGiB?: number): Judged<CatalogProfile> => ({
      id: 'q27-131k', name: 'Qwen3.8 27B · 131,072 window', engine: 'llama-cpp-vulkan', model: 'q27',
      settings: { contextTokens: 131072, gpuLayers: 999, concurrentRequests: 1 },
      origin: 'shipped', from: 'shipped', verdict: { applies: true, why: '' },
      measured: { on: 'R9700', at: '2026-11-22', by: 'test', build: 'b12395', card: { vendor: 'amd', deviceId: '7551' }, servedWindow: 131072, vramGiB: 30.8, ...(freeGiB !== undefined ? { freeGiB } : {}) },
    });
    const card32 = fitCards(r9700Hw)[0]!;
    // Without freeGiB: 30.8 + 0.5 = 31.30 > 31.27 -> refused at the edge
    expect(windowLadder({ bytes: 24 * GIB, catalogMax: 131072, profiles: [mkProfile()], card: card32, hw: r9700Hw }).options.find((o) => o.tokens === 131072)!.fits).toBe(false);
    // With freeGiB: 31.27 recorded -> 31.27 >= 31.27 - 0.1 -> wins as measured on this card and notes tight margin (0.47 GiB spare)
    const won = windowLadder({ bytes: 24 * GIB, catalogMax: 131072, profiles: [mkProfile(31.27)], card: card32, hw: r9700Hw }).options.find((o) => o.tokens === 131072)!;
    expect(won).toMatchObject({ fits: true, basis: 'measured', measured: { here: true } });
    expect(won.fit.headline).toContain('measured with 0.47 GiB to spare');
  });

  it('M3: serverDraft adds -np 4 --kv-unified ONLY when help lists --kv-unified; unread or missing leaves -np unset', () => {
    // 1. Help unread (capabilities undefined): leave -np unset and omit --kv-unified
    const unread = setupSteps(ready()).draft!;
    expect(unread.input.concurrentRequests).toBeUndefined();
    expect(unread.input.extraArgs).toBeUndefined();
    expect(unread.command).not.toContain('-np');
    expect(unread.command).not.toContain('--kv-unified');

    // 2. Help read WITHOUT --kv-unified: NEVER emit -np 4 alone (would divide -c by 4 per request)
    const noUnifiedCaps: LlamaCapabilities = { flags: ['--spec-type', '--mmproj', '--alias', '-np'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: AT };
    const noUnified = setupSteps(ready({ capabilities: noUnifiedCaps })).draft!;
    expect(noUnified.input.concurrentRequests).toBeUndefined();
    expect(noUnified.input.extraArgs).toBeUndefined();
    expect(noUnified.command).not.toContain('-np');
    expect(noUnified.command).not.toContain('--kv-unified');

    // 3. Help read WITH --kv-unified: explicitly emit -np 4 --kv-unified
    const unifiedCaps: LlamaCapabilities = { flags: ['--spec-type', '--mmproj', '--alias', '-np', '--kv-unified'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: AT };
    const withUnified = setupSteps(ready({ capabilities: unifiedCaps })).draft!;
    expect(withUnified.input.concurrentRequests).toBe(DEFAULT_SLOTS);
    expect(withUnified.input.extraArgs).toEqual(['--kv-unified']);
    expect(withUnified.command).toContain('-np 4');
    expect(withUnified.command).toContain('--kv-unified');

    // Catalog profile that applies keeps its -np 1 without --kv-unified even when help lists --kv-unified
    const sha = 'b'.repeat(64);
    const catModel = model('Qwen3.5-4B-Q4_K_M.gguf', 2740937888, {}, { name: 'Qwen3.5 4B', contextLength: 262144 });
    const cat = { catalog: { engines: [], models: [{ id: 'q4', name: 'Qwen3.5 4B', kind: 'text', origin: 'shipped', from: 'shipped', source: { kind: 'huggingface', repo: 'u/q', revision: 'c'.repeat(40) }, files: [{ path: 'Qwen3.5-4B-Q4_K_M.gguf', role: 'model', bytes: 2740937888, sha256: sha }] }], profiles: [{ id: 'q4-32k', name: 'Qwen3.5 4B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'q4', settings: { contextTokens: 32768, gpuLayers: 999, concurrentRequests: 1 }, origin: 'shipped', from: 'shipped', measured: { on: 'x', at: '2026-11-22', by: 'y', build: 'z' }, verdict: { applies: true, why: '' } }] }, problems: [], folder: '', files: [], hardwareAt: AT } as unknown as CatalogReport;
    const fromCat = setupSteps(ready({ library: library([catModel]), catalog: cat, capabilities: unifiedCaps })).draft!;
    expect(fromCat.input.concurrentRequests).toBe(1);
    expect(fromCat.input.extraArgs).toBeUndefined();
    expect(fromCat.command).toContain('-np 1');
    expect(fromCat.command).not.toContain('--kv-unified');
  });

  it('M2: catalog file whose profiles do NOT apply to the card (Gemma 4 on 24 GiB) estimates and launches with the same slot count', () => {
    const gemmaBytes = 17911033984; // 16.68 GiB
    const gemmaFacts: GgufFacts = {
      version: 3, architecture: 'gemma4', name: 'Gemma 4 26B A4B', sizeLabel: '26B-A4B', parameters: 26e9,
      quantization: 'Q5_K_M', quantSource: 'header', contextLength: 262144, layers: 30, kvHeads: 7, keyLength: 512, valueLength: 512,
      tensorCount: 1, headerBytes: 4096, splitCount: null, kind: 'model',
      sliding: { window: 1024, fullLayers: 5, fullKvHeads: 2, fullKeyLength: 512, fullValueLength: 512, slidingLayers: 25, slidingKvHeads: 8, slidingKeyLength: 256, slidingValueLength: 256 },
      notes: [],
    };
    const gemmaLib: LibraryModel = {
      id: 'gemma4', folder: 'D:\\Models', path: 'D:\\Models\\gemma-4-26B-A4B-it-UD-Q5_K_M.gguf', relative: 'gemma-4-26B-A4B-it-UD-Q5_K_M.gguf',
      fileName: 'gemma-4-26B-A4B-it-UD-Q5_K_M.gguf', format: 'gguf', role: 'model', bytes: gemmaBytes, parts: { found: 1, expected: null },
      modifiedAt: AT, header: { state: 'read', facts: gemmaFacts, readBytes: 4096 }, usedBy: [],
    };
    // 23.2 GiB free on a 24 GiB card: fits 256K at 1 slot (22.97 GiB) but NOT at 4 slots (23.56 GiB)
    const rtx4090 = hw([card('nv-2684', 'NVIDIA GeForce RTX 4090', 'nvidia', 24 * GIB, Math.round(23.2 * GIB))]);
    const nonApplyingCat = {
      catalog: {
        engines: [],
        models: [{ id: 'gemma4', name: 'Gemma 4 26B A4B', kind: 'text', origin: 'shipped', from: 'shipped', source: { kind: 'huggingface', repo: 'u/g4', revision: 'c'.repeat(40) }, files: [{ path: 'gemma-4-26B-A4B-it-UD-Q5_K_M.gguf', role: 'model', bytes: gemmaBytes, sha256: 'c'.repeat(64) }] }],
        profiles: [{ id: 'g4-r9700', name: 'Gemma 4 · R9700 only', engine: 'llama-cpp-vulkan', model: 'gemma4', settings: { contextTokens: 131072, gpuLayers: 999, concurrentRequests: 1 }, origin: 'shipped', from: 'shipped', measured: { on: 'R9700', at: '2026-11-24', by: 'test', build: 'b12395', servedWindow: 131072, vramGiB: 22.9 }, verdict: { applies: false, why: 'Needs 30 GiB.' } }],
      },
      problems: [], folder: '', files: [], hardwareAt: AT,
    } as unknown as CatalogReport;
    const unifiedCaps: LlamaCapabilities = { flags: ['--spec-type', '--mmproj', '--alias', '-np', '--kv-unified'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: AT };
    const draft = setupSteps(ready({ hardware: rtx4090, library: library([gemmaLib]), catalog: nonApplyingCat, capabilities: unifiedCaps })).draft!;
    // Launch uses 4 slots (-np 4 --kv-unified), so windowLadder MUST estimate at 4 slots (refusing 256K -> picking 131,072)
    expect(draft.input.concurrentRequests).toBe(4);
    expect(draft.input.extraArgs).toEqual(['--kv-unified']);
    expect(draft.windows.find((w) => w.tokens === 262144)!.fits).toBe(false);
    expect(draft.contextTokens).toBe(131072);
  });

  it('P3: serverDraft uses one flash-attention condition for estimate and launch (capable vs unsupported vs unread help)', () => {
    const llamaLib: LibraryModel = {
      id: 'llama8b', folder: 'D:\\Models', path: 'D:\\Models\\Llama-3.1-8B-Instruct-Q4_K_M.gguf', relative: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf',
      fileName: 'Llama-3.1-8B-Instruct-Q4_K_M.gguf', format: 'gguf', role: 'model', bytes: LLAMA8B_BYTES, parts: { found: 1, expected: null },
      modifiedAt: AT, header: { state: 'read', facts: LLAMA8B_FACTS, readBytes: 4096 }, usedBy: [],
      record: { repo: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF', revision: 'a'.repeat(40), sha256: LLAMA8B_SHA, bytes: LLAMA8B_BYTES, verified: true, holds: true },
    };
    const hwMeasured = rtx4080(11.263);
    // 1. Help read with --flash-attn values: plan and launch both use --flash-attn on
    const fullCaps: LlamaCapabilities = { flags: ['--spec-type', '--mmproj', '--alias', '-np', '--kv-unified', '--flash-attn'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: AT };
    const capable = setupSteps(ready({ hardware: hwMeasured, library: library([llamaLib]), chosenModel: llamaLib.id, capabilities: fullCaps })).draft!;
    expect(capable.contextTokens).toBe(32768);
    expect(capable.windows.find((w) => w.tokens === 32768)).toMatchObject({ fits: true, basis: 'measured', measured: { here: true } });
    expect(capable.input.flashAttention).toBe('on');
    expect(capable.command).toContain('--flash-attn on');
    expect(capable.flashAttentionNote).toBeUndefined();

    // 2. Help read WITHOUT --flash-attn values (old build): neither plan nor launch uses --flash-attn on, and note says why
    const oldCaps: LlamaCapabilities = { flags: ['--flash-attn'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: false, at: AT };
    const unsupported = setupSteps(ready({ hardware: hwMeasured, library: library([llamaLib]), chosenModel: llamaLib.id, capabilities: oldCaps })).draft!;
    expect(unsupported.windows.find((w) => w.tokens === 32768)).toMatchObject({ fits: true, basis: 'estimate' });
    expect(unsupported.input.flashAttention).toBeUndefined();
    expect(unsupported.command).not.toContain('--flash-attn');
    expect(unsupported.flashAttentionNote).toMatch(/does not list --flash-attn values/);

    // 3. Help unread: plan for build default (auto), emit no --flash-attn, and say so in flashAttentionNote
    const unread = setupSteps(ready({ hardware: hwMeasured, library: library([llamaLib]), chosenModel: llamaLib.id })).draft!;
    expect(unread.windows.find((w) => w.tokens === 32768)).toMatchObject({ fits: true, basis: 'estimate' });
    expect(unread.input.flashAttention).toBeUndefined();
    expect(unread.command).not.toContain('--flash-attn');
    expect(unread.flashAttentionNote).toMatch(/--help has not been read yet/);
  });

  it('R1: a tight-only standard ladder steps down to a safe shorter window instead of defaulting to tight, and tight-only at 4K never claims a safe pick', () => {
    const hw4080: HardwareProfile = {
      at: '2026-11-24T00:00:00Z', tookMs: 1, platform: 'win32',
      gpus: [{ id: 'nv', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 16376 * 1024 ** 2, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: Math.round(4.42 * GIB), source: 'nvidia-smi' }, dedicatedFreeBytes: { value: Math.round(11.263 * GIB), source: 'nvidia-smi' } }],
      left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } },
      routes: [{ name: 'Vulkan', state: 'available', evidence: 'vulkan-1.dll', source: 'system32' }], sources: [], notes: [],
    };
    const llamaFacts = { version: 3, architecture: 'llama', name: 'Llama 3.1 8B', sizeLabel: '8B', quantization: 'Q4_K_M', quantSource: 'header' as const, contextLength: 131072, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, parameters: 8e9, tensorCount: 291, headerBytes: 4096, splitCount: null, kind: null, notes: [] };
    // Without matching SHA on 4080 at 11.263 GiB: 32,768 is tight (+0.417 GiB), so windowLadder steps down into SETUP_WINDOWS and picks 16,384 (plain fit)
    const lad = windowLadder({ bytes: 4920739200, facts: llamaFacts, card: fitCards(hw4080)[0]!, hw: hw4080 });
    expect(lad.fits).toBe(true);
    expect(lad.chosen).toBe(16384);
    expect(lad.options.find((o) => o.tokens === 16384)?.fits).toBe(true);
    expect(lad.options.find((o) => o.tokens === 16384)?.tight).toBeUndefined();
    expect(lad.options.find((o) => o.tokens === 32768)).toMatchObject({ fits: true, tight: true });

    // Even when every window down to 4,096 is tight (hybrid/small-KV model with 8.60 GiB weights on 9.063 GiB room:
    // 32K is tight, expanding to 16K/8K/4K is still tight): fits stays false and the note tells the user to choose it themselves
    const smallKvFacts = { ...llamaFacts, layers: 8, kvHeads: 1, keyLength: 64, valueLength: 64 };
    const veryTight = windowLadder({ bytes: Math.round(8.60 * GIB), facts: smallKvFacts, card: fitCards(hw4080)[0]!, hw: hw4080 });
    expect(veryTight.fits).toBe(false);
    expect(veryTight.needsChoice).toBe(true);
    expect(veryTight.options.find((o) => o.tokens === 4096)?.tight).toBe(true);
    expect(veryTight.note).toMatch(/tight, may spill/i);
    expect(veryTight.note).toMatch(/Choose it yourself/i);

    // D1 (2026-11-24): 8.3 GiB Llama-like file on RTX 4080 SUPER at 11.26 GiB free — every window > 4,096 reads "no",
    // 4,096 is tight (+0.25 GiB). serverDraft leaves contextTokens unset and marks windowNeedsChoice so Step 4 never presets tight.
    const tight83: LibraryModel = {
      id: 'tight83', folder: 'F:\\Models', path: 'F:\\Models\\Llama-8.3G.gguf', relative: 'Llama-8.3G.gguf',
      fileName: 'Llama-8.3G.gguf', format: 'gguf', role: 'model', bytes: Math.round(8.3 * GIB),
      parts: { found: 1, expected: null }, modifiedAt: AT, usedBy: [],
      header: { state: 'read', readBytes: 4096, facts: llamaFacts },
    };
    const draft = serverDraft(tight83, { program: VULKAN_BIN, label: 'llama.cpp (Vulkan)', source: 'installed', route: 'vulkan' }, {
      hardware: hw4080, engines: engines({}, [row('llama-cpp-vulkan', 'vulkan', true, [install('llama-cpp-vulkan', 'vulkan', 'b12395')])]),
      library: library([tight83]), profiles: profiles(),
      capabilities: { flags: ['--kv-unified', '--flash-attn'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: AT },
    });
    expect(draft.windowNeedsChoice).toBe(true);
    expect(draft.contextTokens).toBeUndefined();
    expect(draft.input.contextTokens).toBeUndefined();
    expect(draft.command).toBeUndefined();
    expect(draft.windowNote).toMatch(/No window fits .* plainly; only 4,096 tokens fits, and it is tight, may spill/);
    expect(draft.windows.find((w) => w.tokens === 4096)?.tight).toBe(true);
  });
});
