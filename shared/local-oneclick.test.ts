import { describe, expect, it } from 'vitest';
import { judgeCatalog, linkCatalog, validateCatalogFile, type CatalogReport } from './local-catalog';
import type { GpuFact, HardwareProfile } from './local-hardware';
import type { DetectionReport } from './local-backends';
import type { EngineInstall, EngineRowView, EnginesReport, InstallView } from './local-engines';
import type { LibraryModel, LibraryReport } from './local-models';
import type { LaunchProfile, ProfilesReport, ProfileView } from './local-profiles';
import { ENGINE_ROOM_BYTES, ENGINE_TYPICAL_BYTES, ONECLICK_MARGIN_BYTES, filesPresent, folderNameProblem, oneClickFolders, planOneClick, plainName, profileDisplayName, windowForFile, type DriveRead, type OneClickInputs } from './local-oneclick';
import { freedFor, heldMemory, serverDraft, windowLadder } from './local-setup';
import { SHIPPED_CATALOG } from '../server/local/catalog-shipped';

/**
 * The one-click setup's choice (2026-11-22): planOneClick over the shipped catalog and stand-in reports, as the service
 * reads them. Nothing is fetched, started or written.
 */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const AT = '2026-11-22T10:00:00.000Z';
const HOME = 'C:\\Users\\you';
const gpu = (name: string, vendor: GpuFact['vendor'], deviceId: string, totalBytes: number, freeBytes: number): GpuFact => ({ id: `${vendor}-${deviceId}`, name, vendor, vendorId: null, deviceId, driver: null, integrated: { value: false, source: 'vulkaninfo' },
  dedicatedTotalBytes: { value: totalBytes, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: totalBytes - freeBytes, source: 'gpu-counters' }, dedicatedFreeBytes: { value: freeBytes, source: 'gpu-counters' } });
const machine = (...gpus: GpuFact[]): HardwareProfile => ({ at: AT, tookMs: 1, platform: 'win32', gpus, left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] });
const AMD32 = machine(gpu('AMD Radeon AI PRO R9700', 'amd', '7551', 31.86 * GIB, 31.5 * GIB));
const NV16 = machine(gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, 14 * GIB));
const GB8 = machine(gpu('AMD Radeon RX 7600', 'amd', '7480', 8 * GIB, 7.5 * GIB));
const GB4 = machine(gpu('NVIDIA GeForce GTX 1650', 'nvidia', '1f82', 4 * GIB, 3.6 * GIB));

/** The shipped catalog judged against a reading, as GET /api/local/catalog answers it. */
const catalog = (hw: HardwareProfile | null): CatalogReport => {
  const own = validateCatalogFile(SHIPPED_CATALOG, 'shipped');
  if (own.problems.length) throw new Error(own.problems.join('\n'));
  return { catalog: judgeCatalog(linkCatalog([{ origin: 'shipped', source: 'shipped', catalog: own.catalog }]).catalog, hw), problems: [], folder: 'D:\\Data\\local-catalog', files: [], hardwareAt: hw?.at ?? null };
};
const row = (id: string, route: EngineRowView['route'], installs: EngineInstall[] = [], over: Partial<EngineRowView> = {}): EngineRowView => ({
  id, name: id === 'llama-cpp-vulkan' ? 'llama.cpp server (Vulkan)' : id, origin: 'shipped', from: 'shipped', kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', verdict: { applies: true, why: '' }, route, source: 'github-release', repo: 'ggml-org/llama.cpp', installable: { ok: true }, installs, ...over,
});
const install = (tag: string): EngineInstall => ({ engine: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', kind: 'llama-cpp', route: 'vulkan', tag, dir: `D:\\Engines\\llama-cpp-vulkan\\${tag}`, binary: `D:\\Engines\\llama-cpp-vulkan\\${tag}\\llama-server.exe`, files: 40, bytes: 90 * MIB, installedAt: AT, assets: [] });
const engines = (over: Partial<EnginesReport> = {}, rows: EngineRowView[] = [row('llama-cpp-vulkan', 'vulkan')]): EnginesReport => ({ folder: null, engines: rows, detected: [], install: null, catalogFolder: 'D:\\Data\\local-catalog', problems: [], hardwareAt: AT, detectedAt: AT, ...over });
const detection = (where: string[] = []): DetectionReport => ({
  at: AT, tookMs: 10, wsl: { present: false, distros: [] }, docker: { present: false, engineRunning: false, containers: [] }, configured: [], probed: [], notes: [],
  backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', role: 'first', installed: where.length > 0, where, running: false, processes: [], ports: [], install: { line: '', nativeWindows: true }, managed: [] }],
});
const libFile = (folder: string, fileName: string, bytes: number, role: LibraryModel['role'] = 'model'): LibraryModel => ({ id: fileName, folder, path: `${folder}\\${fileName}`, relative: fileName, fileName, format: 'gguf', role, bytes, parts: { found: 1, expected: null }, modifiedAt: AT, header: null, usedBy: [] });
const library = (models: LibraryModel[] = [], folders: string[] = []): LibraryReport => ({
  at: AT, tookMs: 1, folders: folders.map((path) => ({ path, state: 'ok', modelCount: 0, modelBytes: 0, folderBytes: 0, fileCount: 0, drive: { freeBytes: 400 * GIB, totalBytes: 1000 * GIB }, partials: [] })), models, download: null, notes: [], set: null,
});
const lp = (over: Partial<LaunchProfile> = {}): LaunchProfile => ({ id: 'abc12345', name: 'Qwen3.5 9B', backend: 'llama-cpp', executable: 'D:\\Engines\\llama-cpp-vulkan\\b12628\\llama-server.exe', model: 'D:\\Models\\Qwen3.5-9B-Q4_K_M.gguf', port: 9931, contextTokens: 32768, extraArgs: [], leaveRunning: false, startTimeoutSec: 180, ...over });
const view = (state: ProfileView['state'], over: Partial<ProfileView> = {}, p: Partial<LaunchProfile> = {}): ProfileView => ({ profile: lp(p), backendLabel: 'llama.cpp server', startable: true, command: { command: 'x', args: [], env: {}, line: 'llama-server.exe …' }, state, modelBytes: 5 * GIB, ...over });
const profiles = (list: ProfileView[] = []): ProfilesReport => ({ profiles: list, backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 }] });
const drive = (path: string, freeBytes: number | null, d = 'C:'): DriveRead => ({ path, read: HOME, drive: d, freeBytes });

/** A fresh PC: the hardware read, nothing installed, an empty library, no profile, 400 GiB free on C:. */
const fresh = (hw: HardwareProfile | null, over: Partial<OneClickInputs> = {}): OneClickInputs => {
  const eng = over.engines ?? engines(), lib = over.library ?? library();
  const folders = oneClickFolders({ home: HOME, library: lib, engines: eng, ...(over.choice ? { choice: over.choice } : {}) });
  return { hardware: hw, catalog: catalog(hw), engines: eng, detection: detection(), library: lib, profiles: profiles(), folders, space: { models: drive(folders.models, 400 * GIB), engines: drive(folders.engines, 400 * GIB) }, ...over };
};

/** The window choices as "tokens:fits/no/?:basis". */
const ladderOf = (ws: Array<{ tokens: number; fits: boolean; known: boolean; basis: string }>) => ws.map((w) => `${w.tokens}:${w.fits ? 'fits' : w.known ? 'no' : '?'}:${w.basis}`);

describe('which model, on which card', () => {
  it('a 32 GiB AMD card: the model that keeps the most in mind, a tie going to the faster on this card, with its speed and its window', () => {
    const p = planOneClick(fresh(AMD32));
    expect(p.state).toBe('offer');
    // with the long-window runs (2026-11-22) Qwen3.6 35B A3B, Gemma 4 26B A4B and the 9B were each measured at 262,144 on
    // this card; Qwen3.6 decodes fastest of them, and its figure is the run at that very window
    expect(p.model).toMatchObject({ id: 'qwen36-35b-a3b-ud-q5km', name: 'Qwen3.6 35B A3B', picked: 'window', phrase: 'measured on this card', figure: 'about 119 tokens a second at a 262,144 window', window: 262144, windowDefault: 262144, windowMax: { tokens: 262144, from: 'catalog' }, profile: 'qwen36-35b-a3b-262k' });
    expect(p.model!.pickedWhy).toBe('Lattice Aspect picked it because, of the models measured, it can keep the most in mind on your AMD Radeon AI PRO R9700: 262,144 tokens with every layer on the card (measured on this card), as can Gemma 4 26B A4B and Qwen3.5 9B, and it was the fastest of them as measured on this card.');
    expect(p.model!.figureNote).toBeUndefined();
    expect(p.card).toBe('AMD Radeon AI PRO R9700');
    // the list Choose another model opens is the Models tab's suggestions, each with the longest window it fits here:
    // the 27B's 262,144 went over the card, and gpt-oss 20B's own limit is 131,072
    expect(p.suggestions.list.map((s) => [s.model.id, s.window, s.windowFits])).toEqual([['qwen36-35b-a3b-ud-q5km', 262144, true], ['qwen38-27b-q6k-qkv8', 131072, true], ['gemma4-26b-a4b-ud-q5km', 262144, true], ['gpt-oss-20b-q4km', 131072, true], ['qwen35-9b-q4km', 262144, true]]);
  });

  it('a 16 GiB card with the desktop on it (the 4080 SUPER): the 4B at 131,072, measured on this card; what spilled over it is ruled out', () => {
    // the card as the tests read it: 16,376 MiB, 14 GiB free (about 2 GiB taken by the desktop)
    const p = planOneClick(fresh(NV16));
    expect(p.model).toMatchObject({ id: 'qwen35-4b-q4km', picked: 'window', phrase: 'measured on this card', figure: 'about 131 tokens a second at a 131,072 window', window: 131072, windowDefault: 131072, profile: 'qwen35-4b-131k' });
    expect(p.model!.figureNote).toBeUndefined();
    expect(p.model!.pickedWhy).toBe('Lattice Aspect picked it because, of the models measured, it can keep the most in mind on your NVIDIA GeForce RTX 4080 SUPER: 131,072 tokens with every layer on the card (measured on this card).');
    expect(p.card).toBe('NVIDIA GeForce RTX 4080 SUPER');
    expect(ladderOf(p.model!.windows)).toEqual(['262144:no:measured', '131072:fits:measured', '65536:fits:between', '32768:fits:measured']);
    const [w262, w131, w65] = p.model!.windows;
    // 262,144 needs 11.5 GiB as measured on the R9700, within this card's 14 GiB free, but it spilled here: ruled out, said so
    expect(w262).toMatchObject({ fits: false, known: true, measured: { profile: 'Qwen3.5 4B · 262,144 window', here: false }, spilled: { tokens: 262144, profile: 'Qwen3.5 4B · 262,144 window', tokPerSec: 53.9 } });
    expect(w262!.needBytes! / GIB).toBeCloseTo(11.5, 5);
    expect(w262!.headline).toBe('Does not fit: measured on NVIDIA GeForce RTX 4080 SUPER at 262,144 tokens, it went over the card\'s memory and ran at about 54 tokens a second.');
    // 131,072 needs the least any card's run used there: 7.3 GiB on the R9700 (the 4080's 12.7 holds the desktop too), with
    // llama.cpp's 1 GiB margin against the 14 GiB free; the run that held here marks it measured on this card
    expect(w131).toMatchObject({ fits: true, basis: 'measured', measured: { profile: 'Qwen3.5 4B · 131,072 window', here: true } });
    expect(w131!.needBytes! / GIB).toBeCloseTo(7.3, 5);
    expect(w131!.headline).toBe('Likely to fit on NVIDIA GeForce RTX 4080 SUPER, with about 5.7 GiB to spare.');
    // 65,536 lies between 32,768 (3.7 GiB here) and 131,072 (7.3)
    expect(w65!.needBytes! / GIB).toBeCloseTo(4.9, 5);
    expect(p.model!.windowNote).toBe('131,072 tokens is the largest window measured to fit your NVIDIA GeForce RTX 4080 SUPER with every layer on it. 262,144 tokens went over this card\'s memory when it was measured here, so no window from there up fits.');
    // the 9B went over this card at 131,072 and 262,144, so it reaches 65,536; gpt-oss 20B too (its 131,072 needs 14.2 GiB)
    expect(p.suggestions.list.map((s) => [s.model.id, s.window, s.windowFits])).toEqual([['gpt-oss-20b-q4km', 65536, true], ['qwen35-9b-q4km', 65536, true], ['qwen35-4b-q4km', 131072, true]]);
    const nine = planOneClick(fresh(NV16, { choice: { model: 'qwen35-9b-q4km' } }));
    expect(ladderOf(nine.model!.windows)).toEqual(['262144:no:measured', '131072:no:measured', '65536:fits:between', '32768:fits:measured']);
    expect(nine.model!.windows.slice(0, 2).map((w) => w.spilled)).toEqual([{ tokens: 131072, profile: 'Qwen3.5 9B · 131,072 window', tokPerSec: 38.7 }, { tokens: 131072, profile: 'Qwen3.5 9B · 131,072 window', tokPerSec: 38.7 }]);
    // never headlined: the 9B's figure is its run that held here at 32,768, said as shorter than the window it will use
    expect(nine.model).toMatchObject({ window: 65536, phrase: 'measured on this card', figure: 'about 89 tokens a second at a 32,768 window' });
    // with more of the card taken by the desktop (5 GiB in use), still the 4B at 131,072
    const busy = planOneClick(fresh(machine(gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, 11 * GIB))));
    expect(busy.model).toMatchObject({ id: 'qwen35-4b-q4km', window: 131072, phrase: 'measured on this card' });
  });

  it('the owner\'s PC, an R9700 and a 4080 SUPER: Qwen3.6 35B A3B at 262,144 on the R9700, as on the R9700 alone', () => {
    const p = planOneClick(fresh(machine(AMD32.gpus[0]!, NV16.gpus[0]!)));
    expect(p.model).toMatchObject({ id: 'qwen36-35b-a3b-ud-q5km', window: 262144, profile: 'qwen36-35b-a3b-262k', phrase: 'measured on this card', figure: 'about 119 tokens a second at a 262,144 window' });
    expect(p.card).toBe('AMD Radeon AI PRO R9700');
  });

  it('an 8 GiB card: the 4B at 65,536, an estimate between two measurements within its free memory, not the 9B, which fits 32,768 alone', () => {
    const p = planOneClick(fresh(GB8));
    expect(p.model).toMatchObject({ id: 'qwen35-4b-q4km', picked: 'window', phrase: 'measured on another card', figure: 'about 141 tokens a second at a 32,768 window', window: 65536 });
    expect(p.suggestions.list.find((s) => s.model.id === 'qwen35-9b-q4km')).toMatchObject({ window: 32768, windowFits: true });
    expect(p.model!.pickedWhy).toBe('Lattice Aspect picked it because, of the models measured, it can keep the most in mind on your AMD Radeon RX 7600: 65,536 tokens with every layer on the card (an estimate between two measurements).');
    expect(p.model!.windowNote).toBe('65,536 tokens is the largest window estimated to fit your AMD Radeon RX 7600 with every layer on it, between two measurements.');
    // its need, 4.9 GiB between the runs at 32,768 and 131,072, and llama.cpp's 1 GiB margin are within the 7.5 GiB free;
    // 131,072 (7.3 GiB measured, on the R9700) is not
    const w = p.model!.windows.find((o) => o.tokens === 65536)!;
    expect(w).toMatchObject({ basis: 'between', fits: true });
    expect(w.needBytes! / GIB).toBeCloseTo(4.9, 5);
    expect(w.needBytes! + GIB).toBeLessThanOrEqual(7.5 * GIB);
    expect(p.model!.windows.find((o) => o.tokens === 131072)).toMatchObject({ basis: 'measured', fits: false, known: true, measured: { here: false } });
  });

  it('a card where only a short window fits: it says so in plain words rather than offering a long one', () => {
    const p = planOneClick(fresh(machine(gpu('NVIDIA GeForce RTX 3060 Laptop GPU', 'nvidia', '2560', 6 * GIB, 5.2 * GIB))));
    expect(p.model).toMatchObject({ id: 'qwen35-4b-q4km', window: 32768, windowDefault: 32768 });
    expect(p.model!.pickedWhy).toBe('Lattice Aspect picked it because, of the models measured, it can keep the most in mind on your NVIDIA GeForce RTX 3060 Laptop GPU, though only a short window fits: 32,768 tokens with every layer on the card (measured on another card), fine for a chat but too small for long work.');
    expect(p.model!.windowNote).toBe('Only a short window fits your NVIDIA GeForce RTX 3060 Laptop GPU with every layer on it: 32,768 tokens (measured on another card), fine for a chat but too small for long work.');
  });

  it('no hardware reading: nothing is recommended, it says why, and the list is offered; picking from it makes an offer', () => {
    const p = planOneClick(fresh(null));
    expect(p.state).toBe('none');
    expect(p.why).toBe('This PC\'s graphics card has not been read yet, so Lattice Aspect cannot recommend a model. You can still choose one from the list.');
    expect(p.suggestions.list.length).toBeGreaterThan(0);
    expect(planOneClick(fresh(null, { hardwareError: 'nvidia-smi timed out.' })).why).toBe('This PC\'s hardware could not be read (nvidia-smi timed out), so Lattice Aspect cannot recommend a model. You can still choose one from the list.');
    const chosen = planOneClick(fresh(null, { choice: { model: 'qwen35-9b-q4km' } }));
    expect(chosen).toMatchObject({ state: 'offer', model: { id: 'qwen35-9b-q4km', picked: 'yours', phrase: 'measured' } });
    // a model not in the list is not taken from the request
    expect(planOneClick(fresh(null, { choice: { model: 'no-such-model' } })).state).toBe('none');
  });

  it('nothing fits: a 4 GiB card gets the sentence why, and no card at all another one', () => {
    const p = planOneClick(fresh(GB4));
    expect(p).toMatchObject({ state: 'none', why: 'None of the models Lattice Aspect knows fits your NVIDIA GeForce GTX 1650 (4.0 GiB): each needs a card with more memory.' });
    expect(planOneClick(fresh(machine())).why).toBe('Lattice Aspect found no graphics card with a known amount of memory on this PC, and it runs models on a graphics card, so it cannot recommend one. Everything else in Lattice Aspect works without one: on Home, Start here lists the AI tools that run on their makers’ servers (Claude Code, Codex and others) and how to add one.');
  });

  it('a busy card is not a small one: a 16 GiB card with a game on it is told to free memory, and a small card still needs a bigger one', () => {
    const busy = machine(gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, 2.9 * GIB));
    const p = planOneClick(fresh(busy));
    expect(p).toMatchObject({ state: 'none', cardBusy: true });
    expect(p.why).toMatch(/^Your NVIDIA GeForce RTX 4080 SUPER is busy: 2\.9 GiB of its 16\.0 GiB is free right now\. .+ should fit with less running on it\./);
    expect(p.why).not.toContain('more memory');
    // a model asked for by name says the same, and nothing is offered either way
    expect(planOneClick(fresh(busy, { choice: { model: 'qwen35-9b-q4km' } }))).toMatchObject({ state: 'none', cardBusy: true });
    // the same card with the memory back gets its pick, and one too small for every model is never called busy
    expect(planOneClick(fresh(NV16)).state).toBe('offer');
    expect(planOneClick(fresh(machine(gpu('NVIDIA GeForce GTX 1650', 'nvidia', '1f82', 4 * GIB, 1 * GIB)))).cardBusy).toBeUndefined();
  });

  it('reports still being read: nothing is decided', () => {
    expect(planOneClick({ ...fresh(AMD32), catalog: null }).state).toBe('reading');
    expect(planOneClick({ ...fresh(AMD32), library: null }).state).toBe('reading');
  });

  it('model names lose their file-format words for the card; the list keeps the catalog\'s', () => {
    expect(plainName('Qwen3.8 27B (Q6_K, 8-bit attention projections)')).toBe('Qwen3.8 27B');
    expect(plainName('gpt-oss 20B')).toBe('gpt-oss 20B');
  });
});

/** gpt-oss 20B, which the step tests below name (the 16 GiB card's own pick is the 4B since the window choice). */
const OSS: Partial<OneClickInputs> = { choice: { model: 'gpt-oss-20b-q4km' } };

describe('how much it can keep in mind: the window choice', () => {
  it('a 32 GiB card: the ladder to the model\'s own 262,144, each long window measured here, the longest chosen, 32,768 said to be short', () => {
    const p = planOneClick(fresh(AMD32, { choice: { model: 'qwen36-35b-a3b-ud-q5km' } }));
    expect(ladderOf(p.model!.windows)).toEqual(['262144:fits:measured', '131072:fits:measured', '65536:fits:between', '32768:fits:measured']);
    expect(p.model).toMatchObject({ window: 262144, windowDefault: 262144, windowMax: { tokens: 262144, from: 'catalog' }, profile: 'qwen36-35b-a3b-262k' });
    const [w262, w131, w65, w32] = p.model!.windows;
    // 30.1 GiB measured at 262,144 and 27.5 at 131,072 on this card, each with a 0.5 GiB margin against its 31.5 GiB free;
    // 65,536 on the straight line between 25.5 and 27.5
    expect(p.model!.windowNote).toBe('262,144 tokens is the largest window measured to fit your AMD Radeon AI PRO R9700 with every layer on it.');
    expect(w262).toMatchObject({ short: false, basis: 'measured', fits: true, measured: { profile: 'Qwen3.6 35B A3B · 262,144 window', here: true } });
    expect(w262!.needBytes! / GIB).toBeCloseTo(30.1, 5);
    expect(w262!.headline).toBe('Likely to fit on AMD Radeon AI PRO R9700, with about 0.9 GiB to spare.');
    expect(w131!.needBytes! / GIB).toBeCloseTo(27.5, 5);
    expect(w65!.needBytes! / GIB).toBeCloseTo(25.5 + 2 / 3, 5);
    expect(w32).toMatchObject({ short: true, basis: 'measured', fits: true, measured: { profile: 'Qwen3.6 35B A3B · 32,768 window', here: true } });
    expect(w32!.needBytes! / GIB).toBeCloseTo(25.5, 5);
    expect(p.steps[3]!.does).toBe('Save how it runs: 262,144 tokens of conversation it can keep in mind, everything on your AMD Radeon AI PRO R9700.');
  });

  it('a 16 GiB card: gpt-oss 20B to 65,536, from its runs on another card; an 8 GiB card: the 9B at 32,768, since nothing longer fits', () => {
    const oss = planOneClick(fresh(NV16, { choice: { model: 'gpt-oss-20b-q4km' } }));
    // its own limit, 131,072, tops the ladder: 14.2 GiB measured there on the R9700 and a 1 GiB margin are more than 14 free
    expect(ladderOf(oss.model!.windows)).toEqual(['131072:no:measured', '65536:fits:between', '32768:fits:measured']);
    expect(oss.model!.window).toBe(65536);
    const nine = planOneClick(fresh(GB8, { choice: { model: 'qwen35-9b-q4km' } }));
    expect(ladderOf(nine.model!.windows)).toEqual(['262144:no:measured', '131072:no:measured', '65536:no:between', '32768:fits:measured']);
    expect(nine.model).toMatchObject({ window: 32768, windowDefault: 32768 });
  });

  it('a card whose free memory was not read: its total less 3 GiB for the desktop unless known headless, said in the fit\'s lines', () => {
    const unread = machine({ ...AMD32.gpus[0]!, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } });
    const p = planOneClick(fresh(unread, { choice: { model: 'qwen36-35b-a3b-ud-q5km' } }));
    // 30.1 GiB at 262,144 and 0.5 GiB margin and 3 GiB for the desktop are more than its 31.86 GiB; 131,072 (27.5) fits
    expect(ladderOf(p.model!.windows)).toEqual(['262144:no:measured', '131072:fits:measured', '65536:fits:between', '32768:fits:measured']);
    expect(p.model!.window).toBe(131072);
    expect(p.model!.windows[1]!.headline).toBe('Likely to fit on AMD Radeon AI PRO R9700, with about 0.9 GiB to spare.');
    const lines = windowLadder({ bytes: 26456194016, card: { id: 'r', name: 'R9700', vendor: 'amd', totalBytes: 32 * GIB, freeBytes: null, integrated: false } }).options[0]!.fit.lines;
    expect(lines).toContain('Its free memory was not read, so 3.0 GiB of its total is kept for the desktop as well as the margin (an assumption: the reading cannot tell which card drives a display).');
    // A known display card with unread free memory keeps the same 3.0 GiB fallback (no extra desktop-size assumption) and shows the plain display caution
    const winDisplayUnread = machine({ ...AMD32.gpus[0]!, drivesDisplay: { value: true, source: 'display-config' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } });
    const pDisp = planOneClick(fresh(winDisplayUnread, { choice: { model: 'qwen36-35b-a3b-ud-q5km' } }));
    expect(pDisp.model!.window).toBe(131072);
    const dispLines = windowLadder({ bytes: 26456194016, card: { id: 'r', name: 'R9700', vendor: 'amd', totalBytes: 32 * GIB, freeBytes: null, integrated: false, drivesDisplay: true, platform: 'win32' } }).options[0]!.fit.lines;
    expect(dispLines.join('\n')).toContain('3.0 GiB');
    expect(dispLines.join('\n')).toMatch(/also drives a display/i);
    // When drivesDisplay is explicitly false (headless card) and free memory is unread, no desktop fallback is deducted
    const headlessUnread = machine({ ...AMD32.gpus[0]!, drivesDisplay: { value: false, source: 'display-config' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } });
    expect(planOneClick(fresh(headlessUnread, { choice: { model: 'qwen36-35b-a3b-ud-q5km' } })).model!.window).toBe(262144);
  });

  it('no hardware reading: nothing can be shown to fit, so the smallest is set and the card says why', () => {
    const p = planOneClick(fresh(null, { choice: { model: 'qwen35-9b-q4km' } }));
    expect(p.model!.window).toBe(32768);
    expect(p.model!.windows.every((w) => !w.fits && !w.known)).toBe(true);
    expect(p.model!.windowNote).toBe('This PC\'s graphics card has not been read, so no window can be shown to fit; the smallest, 32,768 tokens, is set.');
  });

  it('the owner\'s window: taken when it is on the ladder, carried into the step line; one that is not is ignored', () => {
    const p = planOneClick(fresh(AMD32, { choice: { model: 'qwen36-35b-a3b-ud-q5km', window: 65536 } }));
    expect(p.model).toMatchObject({ window: 65536, windowDefault: 262144 });
    expect(p.steps[3]!.does).toMatch(/^Save how it runs: 65,536 tokens of conversation/);
    expect(planOneClick(fresh(AMD32, { choice: { model: 'qwen36-35b-a3b-ud-q5km', window: 50000 } })).model!.window).toBe(262144);
  });

  it('the model\'s own limit: from the catalog (the 27B), else from its file\'s header once the library holds it', () => {
    const q27 = planOneClick(fresh(AMD32, { choice: { model: 'qwen38-27b-q6k-qkv8' } }));
    expect(q27.model).toMatchObject({ windowMax: { tokens: 262144, from: 'catalog' }, window: 131072 });
    expect(q27.steps[3]!.does).toBe('Save how it runs: 131,072 tokens of conversation it can keep in mind, everything on your AMD Radeon AI PRO R9700.');
    // the 9B's file in the library with a header that says 40,960: the ladder stops there, and 40,960 is offered as its own limit
    const file = { ...libFile('D:\\Models', 'Qwen3.5-9B-Q4_K_M.gguf', 5680522464), header: { state: 'read' as const, readBytes: 1000, facts: { version: 3, architecture: 'qwen35', name: null, sizeLabel: null, parameters: null, quantization: 'Q4_K_M', quantSource: 'header' as const, contextLength: 40960, layers: null, kvHeads: null, keyLength: null, valueLength: null, tensorCount: 1, headerBytes: 1, splitCount: null, kind: null, notes: [] } } };
    const nine = planOneClick(fresh(AMD32, { choice: { model: 'qwen35-9b-q4km' }, library: library([file], ['D:\\Models']) }));
    expect(nine.model).toMatchObject({ windowMax: { tokens: 40960, from: 'header' }, window: 40960 });
    expect(nine.model!.windows.map((w) => [w.tokens, w.own])).toEqual([[40960, true], [32768, false]]);
  });

  it('the run checks the plan\'s window against the file once it is there, lowering it with a sentence when it is above', () => {
    expect(windowForFile(262144, 131072, 32768)).toEqual({ window: 131072, lowered: 'The model\'s own limit, read from its file, is 131,072 tokens, so the window was lowered from 262,144 to 131,072.' });
    expect(windowForFile(131072, 262144, 32768)).toEqual({ window: 131072 });
    expect(windowForFile(131072, null, 32768)).toEqual({ window: 131072 });
    // a run from before the window choice: the walk's own choice stands
    expect(windowForFile(undefined, 262144, 65536)).toEqual({ window: 65536 });
  });

  it('a maximum under the ladder: the ladder stops at it, and it is offered as the model\'s own; under 32,768 it is the only one', () => {
    const card = { id: 'r', name: 'R9700', vendor: 'amd' as const, totalBytes: 32 * GIB, freeBytes: 31 * GIB, integrated: false };
    const facts = (contextLength: number) => ({ version: 3, architecture: 'qwen3', name: null, sizeLabel: null, parameters: null, quantization: null, quantSource: null, contextLength, layers: 36, kvHeads: 8, keyLength: 128, valueLength: 128, tensorCount: 1, headerBytes: 1, splitCount: null, kind: null, notes: [] });
    expect(windowLadder({ bytes: 5 * GIB, facts: facts(40960), card }).options.map((o) => [o.tokens, o.own, o.fits])).toEqual([[40960, true, true], [32768, false, true]]);
    expect(windowLadder({ bytes: 5 * GIB, facts: facts(16384), card }).options.map((o) => o.tokens)).toEqual([16384]);
    // a maximum above the ladder joins it as the model's own
    expect(windowLadder({ bytes: 1 * GIB, facts: facts(524288), card }).options.map((o) => [o.tokens, o.own])).toEqual([[524288, true], [262144, false], [131072, false], [65536, false], [32768, false]]);
  });
});

describe('the steps, their sizes and what is skipped', () => {
  it('a fresh PC: the folders under <home>\\Lattice Aspect, the Vulkan build, the download, then save, start and connect', () => {
    const p = planOneClick(fresh(NV16, OSS));
    expect(p.folders).toEqual({ base: `${HOME}\\Lattice Aspect`, models: `${HOME}\\Lattice Aspect\\models`, engines: `${HOME}\\Lattice Aspect\\engines`, modelsInLibrary: false, enginesChosen: false, named: false });
    expect(p.steps.map((s) => s.id)).toEqual(['folders', 'engine', 'model', 'profile', 'start', 'connect']);
    expect(p.steps.filter((s) => s.skip)).toEqual([]);
    expect(p.steps[0]!.does).toBe(`Make ${HOME}\\Lattice Aspect\\models for the model and ${HOME}\\Lattice Aspect\\engines for the program that runs it.`);
    expect(p.steps[1]).toMatchObject({ bytes: ENGINE_TYPICAL_BYTES, does: 'Get llama.cpp, the free program that runs the model: the newest build for graphics cards of every make, from its publisher\'s GitHub page (about 37 MiB).' });
    expect(p.steps[2]).toMatchObject({ bytes: 11624759488, does: 'Download gpt-oss 20B (10.8 GiB) from Hugging Face, and check every file is exactly the one published.' });
    // gpt-oss 20B's own limit is in the catalog now (131,072), so the line no longer says it may be lowered
    expect(p.steps[3]!.does).toBe('Save how it runs: 65,536 tokens of conversation it can keep in mind, everything on your NVIDIA GeForce RTX 4080 SUPER.');
    expect(p.downloadBytes).toBe(11624759488 + ENGINE_TYPICAL_BYTES);
    expect(p.space).toEqual([{ drive: 'C:', needBytes: 11624759488 + ENGINE_ROOM_BYTES + ONECLICK_MARGIN_BYTES, freeBytes: 400 * GIB, enough: true }]);
    expect(p.blocked).toBeUndefined();
    expect(p.engine).toEqual({ have: false, id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', bytes: ENGINE_TYPICAL_BYTES, exact: false });
  });

  it('an engine already present (a build Lattice Aspect installed, or one detection found): its step is skipped, its folder not made', () => {
    const installed = planOneClick(fresh(NV16, { ...OSS, engines: engines({ folder: { path: 'D:\\Engines', freeBytes: 1, totalBytes: 1 } }, [row('llama-cpp-vulkan', 'vulkan', [install('b12628')])]) }));
    expect(installed.engine).toMatchObject({ have: true, label: 'llama.cpp b12628 (Vulkan), installed by Lattice Aspect' });
    expect(installed.steps[1]).toMatchObject({ skip: 'Already on this PC: llama.cpp b12628 (Vulkan), installed by Lattice Aspect.' });
    expect(installed.steps[0]!.does).toBe(`Make ${HOME}\\Lattice Aspect\\models for the model.`);
    expect(installed.downloadBytes).toBe(11624759488);
    const winget = 'C:\\Users\\you\\AppData\\Local\\Microsoft\\WinGet\\Links\\llama-server.exe';
    const found = planOneClick(fresh(NV16, { ...OSS, detection: detection([winget]) }));
    expect(found.engine).toEqual({ have: true, label: `llama.cpp server found at ${winget}`, program: winget, short: 'llama-server.exe in Links' });
    // the step names the program and its folder; the whole path is its tooltip
    expect(found.steps[1]).toMatchObject({ skip: 'Already on this PC: llama-server.exe in Links.', title: winget });
    // a Check already made gives the exact size
    const checked = planOneClick(fresh(NV16, { ...OSS, engines: engines({}, [row('llama-cpp-vulkan', 'vulkan', [], { check: { engine: 'llama-cpp-vulkan', at: AT, tag: 'b12700', assets: [{ name: 'llama-b12700-bin-win-vulkan-x64.zip', bytes: 40 * MIB }] } })]) }));
    expect(checked.engine).toMatchObject({ have: false, bytes: 40 * MIB, exact: true });
    expect(checked.steps[1]!.does).toContain('(40 MiB)');
  });

  it('a file of the model\'s name that is not the catalog\'s (the owner\'s 4B, 2026-11-23) is said, and blocks the press when the download would land on it', () => {
    // the owner's file: the publisher's file and a second copy of its last 1,361,931 bytes, under a record whose check no
    // longer holds; in the folder the one-press setup downloads into
    const bad = (folder: string): LibraryModel => ({ ...libFile(folder, 'Qwen3.5-4B-Q4_K_M.gguf', 2742299819), path: `${folder}\\unsloth--Qwen3.5-4B-GGUF\\Qwen3.5-4B-Q4_K_M.gguf`, relative: 'unsloth--Qwen3.5-4B-GGUF\\Qwen3.5-4B-Q4_K_M.gguf',
      record: { repo: 'unsloth/Qwen3.5-4B-GGUF', revision: 'e87f176479d0855a907a41277aca2f8ee7a09523', sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4', bytes: 2740937888, verified: true, holds: false, why: 'it is 2,742,299,819 bytes now (1,361,931 more)' } });
    const here = planOneClick(fresh(NV16, { choice: { model: 'qwen35-4b-q4km' }, library: library([bad('D:\\Models')], ['D:\\Models']) }));
    expect(here.model).toMatchObject({ id: 'qwen35-4b-q4km', missingBytes: 2740937888 });
    expect(here.model!.present).toBeUndefined();
    expect(here.model!.sameName).toBe('D:\\Models\\unsloth--Qwen3.5-4B-GGUF\\Qwen3.5-4B-Q4_K_M.gguf is not the catalog\'s file (2,742,299,819 bytes, not 2,740,937,888; its set\'s record says it was verified, but it is 2,742,299,819 bytes now (1,361,931 more)), so it is not used here.');
    expect(here.blocked).toBe('The download would put the catalog\'s Qwen3.5-4B-Q4_K_M.gguf where D:\\Models\\unsloth--Qwen3.5-4B-GGUF\\Qwen3.5-4B-Q4_K_M.gguf already is, and Lattice Aspect never overwrites a file. Move that file out of the folder (or choose another models folder), then press again.');
    // the same file in another library folder than the one downloaded into: said, and the catalog's file comes beside it
    const elsewhere = planOneClick(fresh(NV16, { choice: { model: 'qwen35-4b-q4km' }, library: library([bad('F:\\Other')], ['D:\\Models', 'F:\\Other']) }));
    expect(elsewhere.model!.sameName).toMatch(/^F:\\Other\\unsloth--Qwen3\.5-4B-GGUF\\Qwen3\.5-4B-Q4_K_M\.gguf is not the catalog's file .* so it is not used here and the catalog's file is downloaded beside the others\.$/);
    expect(elsewhere.blocked).toBeUndefined();
  });

  it('files already present at their sizes: the download is skipped and nothing is fetched; a file of another size is not the model', () => {
    const lib = library([libFile('D:\\Models', 'gpt-oss-20b-Q4_K_M.gguf', 11624759488)], ['D:\\Models']);
    const p = planOneClick(fresh(NV16, { ...OSS, library: lib }));
    expect(p.model).toMatchObject({ missingBytes: 0, present: 'D:\\Models\\gpt-oss-20b-Q4_K_M.gguf' });
    expect(p.steps[2]).toMatchObject({ skip: 'Its files are already in the model library: D:\\Models\\gpt-oss-20b-Q4_K_M.gguf.' });
    expect(p.folders.models).toBe('D:\\Models');
    expect(p.steps[0]!.does).toBe(`Make ${HOME}\\Lattice Aspect\\engines for the program that runs it.`);
    expect(p.space).toEqual([{ drive: 'C:', needBytes: ENGINE_ROOM_BYTES + ONECLICK_MARGIN_BYTES, freeBytes: 400 * GIB, enough: true }]);
    const other = planOneClick(fresh(NV16, { ...OSS, library: library([libFile('D:\\Models', 'gpt-oss-20b-Q4_K_M.gguf', 1234)], ['D:\\Models']) }));
    expect(other.model?.missingBytes).toBe(11624759488);
    // the 27B's set is the MTP file and the projector. Until 2026-11-23 the model file alone on disk still offered "Download
    // Qwen3.8 27B (885 MiB of 22.5 GiB)" (found on the owner's PC: Download offered for a model already there); now the model
    // is here, nothing is downloaded, and the missing projector is said, not fetched
    const half = planOneClick(fresh(AMD32, { choice: { model: 'qwen38-27b-q6k-qkv8' }, library: library([libFile('D:\\Models', 'Qwen3.8-27B-Q6_K-QKV8-MTP.gguf', 23183967552)], ['D:\\Models']) }));
    expect(half.model).toMatchObject({ missingBytes: 0, present: 'D:\\Models\\Qwen3.8-27B-Q6_K-QKV8-MTP.gguf', extra: 'Its vision projector (885 MiB) is not on this PC, so nothing is downloaded for it and image input stays off. Advanced › Models can fetch it later.' });
    expect(half.steps[2]).toMatchObject({ does: 'Use Qwen3.8 27B, already on this PC.', skip: 'Its model file is already in the model library: D:\\Models\\Qwen3.8-27B-Q6_K-QKV8-MTP.gguf.' });
    expect(half.steps.map((s) => s.does).join(' ')).not.toMatch(/Download/);
    expect(half.downloadBytes).toBe(ENGINE_TYPICAL_BYTES);
    expect(filesPresent(catalog(AMD32).catalog.models.find((m) => m.id === 'qwen38-27b-q6k-qkv8')!, library([libFile('D:\\Models', 'mmproj-Qwen3.8-27B-F16.gguf', 927607008)]))).toMatchObject({ missing: [expect.objectContaining({ path: 'Qwen3.8-27B-Q6_K-QKV8-MTP.gguf' })] });
  });

  it('too little free space: it refuses in one sentence, Set it up cannot be pressed; a drive that could not be read does not block', () => {
    const p = planOneClick(fresh(NV16, { ...OSS, space: { models: drive('x', 6 * GIB), engines: drive('y', 6 * GIB) } }));
    expect(p.blocked).toBe('There is not enough free space on C: for this: it needs 13.1 GiB and has 6.0 GiB. Change the folder to one on a drive with more room, or choose a smaller model.');
    expect(p.space[0]).toMatchObject({ enough: false });
    const unknown = planOneClick(fresh(NV16, { ...OSS, space: { models: drive('x', null), engines: drive('y', null) } }));
    expect(unknown.blocked).toBeUndefined();
    expect(unknown.space[0]).toMatchObject({ freeBytes: null, enough: null });
    // two drives: the model's and the program's each need their own room
    const two = planOneClick(fresh(NV16, { ...OSS, space: { models: drive('x', 400 * GIB, 'D:'), engines: drive('y', 100 * MIB, 'C:') } }));
    expect(two.space.map((d) => [d.drive, d.enough])).toEqual([['D:', true], ['C:', false]]);
    expect(two.blocked).toMatch(/^There is not enough free space on C: for this/);
  });

  it('paused, or another transfer running: it waits, saying why', () => {
    expect(planOneClick(fresh(NV16, { ...OSS, paused: 'Lattice Aspect is paused (hold).' })).blocked).toBe('Lattice Aspect is paused (hold). Set it up can start once Lattice Aspect is resumed.');
    const running: InstallView = { id: 'i', engine: 'llama-cpp-vulkan', engineName: 'llama.cpp server (Vulkan)', state: 'running', step: 'download', steps: [], files: [], download: null, startedAt: AT };
    expect(planOneClick(fresh(NV16, { ...OSS, engines: engines({ install: running }) })).blocked).toBe('An install of llama.cpp server (Vulkan) is running under Advanced: Set it up can start once it ends.');
  });

  it('a folder the owner names: its models and engines folders; a bad one is refused before anything is read', () => {
    const p = planOneClick(fresh(NV16, { ...OSS, choice: { folder: 'E:\\AI' }, library: library([], ['D:\\Models']) }));
    expect(p.folders).toMatchObject({ base: 'E:\\AI', models: 'E:\\AI\\models', engines: 'E:\\AI\\engines', named: true, modelsInLibrary: false });
    // without a name, an existing library folder is used for the model
    expect(planOneClick(fresh(NV16, { ...OSS, library: library([], ['D:\\Models']) })).folders).toMatchObject({ models: 'D:\\Models', modelsInLibrary: true });
    expect(folderNameProblem('relative\\path')).toBe('relative\\path is not a full path on one of this PC\'s drives, such as D:\\Lattice Aspect.');
    expect(folderNameProblem('D:\\')).toBe('D:\\ is a whole drive. Name a folder on it, such as D:\\Lattice Aspect.');
    expect(folderNameProblem('\\\\server\\share')).toMatch(/is not a full path/);
    expect(folderNameProblem('E:\\AI')).toBeUndefined();
  });
});

describe('a model already set up', () => {
  it('a server running: the card is its status, with the endpoint and the model name New agent preselects', () => {
    const p = planOneClick(fresh(AMD32, { profiles: profiles([view('running', { endpointId: 'profile-abc12345' })]) }));
    expect(p).toMatchObject({ state: 'server', server: { profileId: 'abc12345', name: 'Qwen3.5 9B', state: 'running', endpoint: 'profile-abc12345', model: 'qwen3.5-9b', startable: true, window: 32768 } });
    // asking from the status card to set up another model makes an offer again
    expect(planOneClick(fresh(AMD32, { profiles: profiles([view('running')]), choice: { model: 'qwen35-9b-q4km', another: true } })).state).toBe('offer');
  });

  it('a run for a model picked from the list ends on the status card, not the offer, and so after a reload (the bug of 2026-11-22)', () => {
    // the page still holds the owner's pick when the run ends; the run's own profile is running
    const own = { ownProfile: 'd45a2502', profiles: profiles([view('running', { endpointId: 'profile-d45a2502', servedWindow: 131072 }, { id: 'd45a2502', name: 'Qwen3.5-9B', contextTokens: 131072 })]) };
    const picked = planOneClick(fresh(AMD32, { ...own, choice: { model: 'qwen35-9b-q4km', window: 131072 } }));
    expect(picked).toMatchObject({ state: 'server', server: { profileId: 'd45a2502', state: 'running', endpoint: 'profile-d45a2502', window: 131072 } });
    expect(picked.steps).toEqual([]);
    // a reload: the page asks with no choice at all
    expect(planOneClick(fresh(AMD32, own))).toMatchObject({ state: 'server', server: { profileId: 'd45a2502' } });
    // stopped, it is still the status card (with its own Start), not an offer to set it up again
    const stopped = { ownProfile: 'd45a2502', profiles: profiles([view('stopped', {}, { id: 'd45a2502', name: 'Qwen3.5-9B' })]) };
    expect(planOneClick(fresh(AMD32, { ...stopped, choice: { model: 'qwen35-9b-q4km' } }))).toMatchObject({ state: 'server', server: { state: 'stopped' } });
  });

  it('not running: the run\'s own profile first, else a llama.cpp profile whose file is there; a failed start keeps its last lines', () => {
    expect(planOneClick(fresh(AMD32, { profiles: profiles([view('stopped')]) })).server).toMatchObject({ state: 'stopped', profileId: 'abc12345' });
    expect(planOneClick(fresh(AMD32, { profiles: profiles([view('stopped', { modelBytes: undefined })]) })).state).toBe('offer');
    const own = planOneClick(fresh(AMD32, { ownProfile: 'own00001', profiles: profiles([view('stopped'), view('failed', { modelBytes: undefined, detail: 'It ended with exit code 1.', lines: ['a', 'b'] }, { id: 'own00001', name: 'Mine' })]) }));
    expect(own.server).toMatchObject({ profileId: 'own00001', state: 'failed', detail: 'It ended with exit code 1.', lines: ['a', 'b'] });
  });
});

// ------------------------------------------------------------------------------------------------ found on the owner's PC

const Q9 = 'D:\\Models\\Qwen3.5-9B-Q4_K_M.gguf', Q9_BYTES = 5680522464;
const A3B = 'D:\\Models\\Qwen3.6-35B-A3B-UD-Q5_K_M.gguf', A3B_BYTES = 26456194016;

describe('the one-press card\'s display faults (2026-11-23)', () => {
  it('one spelling: a profile the setup named from the file\'s header ("Qwen3.5-9B") reads as the catalog\'s "Qwen3.5 9B" on the status card', () => {
    // the profile the one-press run saved before 2026-11-23: named by serverDraft from the header, as the card then showed it
    const old = view('running', { endpointId: 'profile-d45a2502', modelBytes: Q9_BYTES }, { id: 'd45a2502', name: 'Qwen3.5-9B', model: Q9 });
    expect(planOneClick(fresh(AMD32, { profiles: profiles([old]) })).server).toMatchObject({ name: 'Qwen3.5 9B', model: 'qwen3.5-9b' });
    expect(profileDisplayName(old, catalog(AMD32))).toBe('Qwen3.5 9B');
    // a file that is not a catalog model's keeps its profile's own name, as does one of another size
    expect(profileDisplayName(view('running', { modelBytes: 1234 }, { name: 'My-Own_Model', model: 'D:\\Models\\mine.gguf' }), catalog(AMD32))).toBe('My-Own_Model');
    expect(profileDisplayName(view('running', { modelBytes: Q9_BYTES - 1 }, { name: 'Qwen3.5-9B', model: Q9 }), catalog(AMD32))).toBe('Qwen3.5-9B');
  });

  it('memory our own running server holds is not counted against that same model, and the card says what is loaded', () => {
    const lib = library([libFile('D:\\Models', 'Qwen3.6-35B-A3B-UD-Q5_K_M.gguf', A3B_BYTES)], ['D:\\Models']);
    const running = view('running', { endpointId: 'profile-abc12345', servedWindow: 131072, modelBytes: A3B_BYTES }, { name: 'Qwen3.6 35B A3B', model: A3B, contextTokens: 131072 });
    const held = heldMemory({ profiles: profiles([running]), library: lib, catalog: catalog(AMD32), hardware: AMD32 });
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ card: 'amd-7551', cardName: 'AMD Radeon AI PRO R9700', name: 'Qwen3.6 35B A3B', fileName: 'Qwen3.6-35B-A3B-UD-Q5_K_M.gguf', fileBytes: A3B_BYTES, window: 131072 });
    expect(held[0]!.bytes).toBeGreaterThan(A3B_BYTES);
    // what Windows reads while it runs: the card's free memory less what the server holds
    const loaded = machine(gpu('AMD Radeon AI PRO R9700', 'amd', '7551', 31.86 * GIB, 31.5 * GIB - held[0]!.bytes));
    const asked = { profiles: profiles([running]), library: lib, choice: { model: 'qwen36-35b-a3b-ud-q5km', another: true } };
    // before: judged against what is left beside itself, the running model is not even offered (it "does not fit")
    const before = planOneClick(fresh(loaded, asked));
    expect(before.model?.id).not.toBe('qwen36-35b-a3b-ud-q5km');
    // now: its own memory counts as free for it, the window it runs at fits, and the line says what is loaded
    const after = planOneClick(fresh(loaded, { ...asked, held }));
    expect(after.model?.id).toBe('qwen36-35b-a3b-ud-q5km');
    expect(after.model?.windows.find((w) => w.tokens === 131072)?.fits).toBe(true);
    expect(after.model?.loaded).toMatch(/^Qwen3\.6 35B A3B is running on your AMD Radeon AI PRO R9700 now at 131,072 tokens; the memory it holds there \(about \d+\.\d GiB, (an estimate|as measured for it)\) is counted as free for it/);
    // another model on that card is judged against what is really free, and told what is loaded
    const other = planOneClick(fresh(loaded, { ...asked, choice: { model: 'qwen35-4b-q4km', another: true }, held }));
    expect(other.model?.loaded).toMatch(/^Lattice Aspect's own Qwen3\.6 35B A3B is running on your AMD Radeon AI PRO R9700 at 131,072 tokens and holds about \d+\.\d GiB of it/);
    expect(freedFor(loaded, held, { fileName: 'Qwen3.5-4B-Q4_K_M.gguf', bytes: 2740937888 })).toBe(loaded);
    // the reading's free memory is never raised above the card's total
    expect(freedFor(AMD32, held, { fileName: 'Qwen3.6-35B-A3B-UD-Q5_K_M.gguf', bytes: A3B_BYTES }).gpus[0]!.dedicatedFreeBytes.value).toBe(31.86 * GIB);
  });

  it('which card a server of ours is on: the device its profile names, from the build\'s own list, else the only card; never a guess', () => {
    const two = machine(gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, 14 * GIB), gpu('AMD Radeon AI PRO R9700', 'amd', '7551', 31.86 * GIB, 10 * GIB));
    const on = (devices?: string) => view('running', { modelBytes: A3B_BYTES }, { name: 'Qwen3.6 35B A3B', model: A3B, contextTokens: 131072, ...(devices ? { devices } : {}) });
    const listed = () => [{ id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER', totalMiB: 16376, freeMiB: 14000 }, { id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700', totalMiB: 32624, freeMiB: 10000 }];
    expect(heldMemory({ profiles: profiles([on('Vulkan1')]), library: null, catalog: catalog(two), hardware: two, devices: listed }).map((h) => h.cardName)).toEqual(['AMD Radeon AI PRO R9700']);
    // two cards and no device list read in this run: not attributed
    expect(heldMemory({ profiles: profiles([on('Vulkan1')]), library: null, catalog: catalog(two), hardware: two })).toEqual([]);
    expect(heldMemory({ profiles: profiles([on()]), library: null, catalog: catalog(two), hardware: two, devices: listed })).toEqual([]);
    // across two cards: not attributed; stopped: nothing held
    expect(heldMemory({ profiles: profiles([on('Vulkan0,Vulkan1')]), library: null, catalog: catalog(two), hardware: two, devices: listed })).toEqual([]);
    expect(heldMemory({ profiles: profiles([view('stopped', { modelBytes: A3B_BYTES }, { model: A3B })]), library: null, catalog: catalog(AMD32), hardware: AMD32 })).toEqual([]);
  });
});

/** The owner's PC as list 3 met it on 2026-11-23: the 16 GiB RTX 4080 SUPER with the desktop on it beside the 32 GiB R9700,
 * the starter models in the library. */
const OWNER = machine(gpu('AMD Radeon AI PRO R9700', 'amd', '7551', 31.86 * GIB, 31.5 * GIB), gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, 11 * GIB));
const STARTERS = library([
  libFile('F:\\Starter', 'Qwen3.5-4B-Q4_K_M.gguf', 2740937888), libFile('F:\\Starter', 'Qwen3.5-9B-Q4_K_M.gguf', 5680522464),
  libFile('F:\\Starter', 'gpt-oss-20b-Q4_K_M.gguf', 11624759488), libFile('F:\\Starter', 'Qwen3.6-35B-A3B-UD-Q5_K_M.gguf', 26456194016),
], ['F:\\Starter']);

describe('the owner chooses the model and the card (2026-11-23, list 3 real use)', () => {
  it('the default pick is as before; the cards are offered in a few words; the list reaches every model that fits, not five', () => {
    const p = planOneClick(fresh(OWNER, { library: STARTERS }));
    expect(p.model).toMatchObject({ id: 'qwen36-35b-a3b-ud-q5km', picked: 'window' });
    expect(p.card).toBe('AMD Radeon AI PRO R9700');
    expect(p.cardChosen).toBeUndefined();
    expect(p.cards.map((c) => [c.id, c.short])).toEqual([['amd-7551', 'Radeon AI PRO R9700'], ['nvidia-2702', 'RTX 4080 SUPER']]);
    // the Models tab's suggestions stay five; the card's list holds the 4B too, which the five left out on this PC
    expect(p.suggestions.list).toHaveLength(5);
    expect(p.choices.map((c) => c.id)).toEqual(['qwen36-35b-a3b-ud-q5km', 'qwen38-27b-q6k-qkv8', 'gemma4-26b-a4b-ud-q5km', 'gpt-oss-20b-q4km', 'qwen35-9b-q4km', 'qwen35-4b-q4km']);
    expect(p.choices.find((c) => c.id === 'qwen35-4b-q4km')).toMatchObject({ kind: 'catalog', here: 'F:\\Starter\\Qwen3.5-4B-Q4_K_M.gguf' });
  });

  it('the language model on the 16 GB card, the 32 GB card left free: one choice of card, then one click', () => {
    const p = planOneClick(fresh(OWNER, { library: STARTERS, choice: { card: 'nvidia-2702' } }));
    expect(p.state).toBe('offer');
    expect(p.cardChosen).toBe('nvidia-2702');
    expect(p.card).toBe('NVIDIA GeForce RTX 4080 SUPER');
    // on that card alone the plan's own pick is the 4B at 131,072, measured there, already on this PC
    expect(p.model).toMatchObject({ id: 'qwen35-4b-q4km', window: 131072, windowDefault: 131072, phrase: 'measured on this card', missingBytes: 0, present: 'F:\\Starter\\Qwen3.5-4B-Q4_K_M.gguf' });
    expect(p.downloadBytes).toBe(p.engine?.have ? 0 : p.engine!.bytes);
    // the window choice is judged for the 4080: 262,144 went over it when measured there
    expect(p.model!.windows.find((x) => x.tokens === 262144)).toMatchObject({ fits: false, spilled: { tokens: 262144 } });
    // only what fits the 4080 (11 GiB free beside the desktop) is listed: never the 35B A3B, Gemma, or gpt-oss 20B's 10.8 GiB
    expect(p.choices.map((c) => c.id)).toEqual(['qwen35-9b-q4km', 'qwen35-4b-q4km']);
    expect(p.choices.every((c) => c.card === 'NVIDIA GeForce RTX 4080 SUPER')).toBe(true);
    // named by an agent or the voice in a few words: the same card
    expect(planOneClick(fresh(OWNER, { library: STARTERS, choice: { card: 'RTX 4080 SUPER' } })).cardChosen).toBe('nvidia-2702');
  });

  it('a model named from the list is planned as itself, never swapped; one that does not fit the card chosen says so', () => {
    const four = planOneClick(fresh(OWNER, { library: STARTERS, choice: { model: 'qwen35-4b-q4km' } }));
    expect(four.model).toMatchObject({ id: 'qwen35-4b-q4km', picked: 'yours' });
    const big = planOneClick(fresh(OWNER, { library: STARTERS, choice: { model: 'qwen36-35b-a3b-ud-q5km', card: 'nvidia-2702' } }));
    expect(big.state).toBe('none');
    expect(big.why).toBe('Qwen3.6 35B A3B does not fit your NVIDIA GeForce RTX 4080 SUPER with every layer on it, so it cannot be set up in one click there. Choose another model or another card.');
    expect(big.model).toBeUndefined();
  });

  it('a card that is not this PC\'s is said, and the card is chosen as usual', () => {
    const p = planOneClick(fresh(OWNER, { library: STARTERS, choice: { card: 'Arc B70' } }));
    expect(p.cardProblem).toBe('"Arc B70" is not one of this PC\'s graphics cards (Radeon AI PRO R9700, RTX 4080 SUPER), so the card was chosen as usual.');
    expect(p.card).toBe('AMD Radeon AI PRO R9700');
  });

  it('a model file of the library that is no catalog model\'s file is listed, and set up from where it is with nothing to fetch', () => {
    // the 4B as list 3 found it on disk: the catalog's name, another size (so not the catalog's file)
    const odd = libFile('F:\\Starter', 'Qwen3.5-4B-Q4_K_M.gguf', 2742299819);
    const lib = library([odd], ['F:\\Starter']);
    const p = planOneClick(fresh(OWNER, { library: lib, choice: { card: 'nvidia-2702' } }));
    const row = p.choices.find((c) => c.kind === 'library')!;
    expect(row).toMatchObject({ id: 'file:Qwen3.5-4B-Q4_K_M.gguf', name: 'Qwen3.5-4B-Q4_K_M', here: 'F:\\Starter\\Qwen3.5-4B-Q4_K_M.gguf', card: 'NVIDIA GeForce RTX 4080 SUPER', phrase: 'not measured on this PC' });
    const set = planOneClick(fresh(OWNER, { library: lib, choice: { model: row.id, card: 'nvidia-2702' } }));
    expect(set.state).toBe('offer');
    expect(set.model).toMatchObject({ id: 'file:Qwen3.5-4B-Q4_K_M.gguf', picked: 'yours', missingBytes: 0, present: 'F:\\Starter\\Qwen3.5-4B-Q4_K_M.gguf' });
    expect(set.card).toBe('NVIDIA GeForce RTX 4080 SUPER');
    expect(set.downloadBytes).toBe(set.engine?.have ? 0 : set.engine!.bytes);
    expect(set.steps.find((s) => s.id === 'model')!.skip).toMatch(/already in the model library/);
  });
});

describe('the walk\'s form follows the card picked in it (2026-11-23, list 3 real use: F5)', () => {
  it('each device the build lists has its own windows: on the 4080 a 262,144 window does not read "fits", where a run spilled', () => {
    const four = libFile('F:\\Starter', 'Qwen3.5-4B-Q4_K_M.gguf', 2740937888);
    const devices = [{ id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER', totalMiB: 16376, freeMiB: 11264 }, { id: 'Vulkan2', name: 'AMD Radeon AI PRO R9700', totalMiB: 32624, freeMiB: 32256 }];
    const engine = { program: 'C:\\llama\\llama-server.exe', label: 'llama.cpp server found at C:\\llama\\llama-server.exe', source: 'detected' as const };
    const state = { hardware: OWNER, catalog: catalog(OWNER), library: library([four], ['F:\\Starter']), profiles: profiles(), detection: detection(), devices };
    const d = serverDraft(four, engine, state);
    // the walk's own pick is the roomier R9700, where 262,144 fits
    expect(d.devices).toBe('Vulkan2');
    expect(d.windows.find((w) => w.tokens === 262144)!.fits).toBe(true);
    expect(d.byDevice!.Vulkan2!.windows.find((w) => w.tokens === 262144)!.fits).toBe(true);
    // picked in the form, the 4080: 262,144 went over it when measured; the largest that fits there is 131,072
    const on4080 = d.byDevice!.Vulkan0!;
    expect(on4080.card).toBe('NVIDIA GeForce RTX 4080 SUPER');
    expect(on4080.windows.find((w) => w.tokens === 262144)).toMatchObject({ fits: false, spilled: { tokens: 262144 } });
    expect(on4080.contextTokens).toBe(131072);
    expect(on4080.windowNote).toMatch(/RTX 4080 SUPER/);
    // the card chosen on the one-press card: the draft is made on it, with its device from the build's own list
    const chosen = serverDraft(four, engine, { ...state, card: 'nvidia-2702' });
    expect(chosen).toMatchObject({ devices: 'Vulkan0', card: 'NVIDIA GeForce RTX 4080 SUPER', contextTokens: 131072 });
    expect(chosen.cardNote).toBe('Vulkan0 · NVIDIA GeForce RTX 4080 SUPER: the card you chose.');
  });

  it('P3: planOneClick uses the same flash-attention condition as serverDraft — only claims -fa on holds when build --help confirms it', () => {
    const busyR9700 = machine({ ...gpu('AMD Radeon AI PRO R9700', 'amd', '7551', Math.round(31.86 * GIB), 12481998848), drivesDisplay: { value: false, source: 'display-config' } });
    // Capable build: A2a-qwen35-4b-256k (-fa on, 11.63 GiB free) wins at 262,144
    const cap = planOneClick(fresh(busyR9700, { choice: { model: 'qwen35-4b-q4km' }, capabilities: { flags: ['--kv-unified', '--flash-attn'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: AT } }));
    expect(cap.model!.window).toBe(262144);
    expect(cap.model!.flashAttentionNote).toBeUndefined();
    // Unread --help: does NOT claim the -fa on hold; falls back to 131,072 and notes why
    const unread = planOneClick(fresh(busyR9700, { choice: { model: 'qwen35-4b-q4km' } }));
    expect(unread.model!.window).toBe(131072);
    expect(unread.model!.flashAttentionNote).toMatch(/--help has not been read/i);
    // Older build lacking --flash-attn values: does NOT claim the -fa on hold and notes why
    const oldBuild = planOneClick(fresh(busyR9700, { choice: { model: 'qwen35-4b-q4km' }, capabilities: { flags: [], specTypes: [], kvTypes: [], loadModes: [], flashAttention: false, at: AT } }));
    expect(oldBuild.model!.window).toBe(131072);
    expect(oldBuild.model!.flashAttentionNote).toMatch(/does not list --flash-attn/i);
  });

  it('R1: one-click never auto-lands on a tight window — steps down to 16K when safe, or blocks until the person chooses a tight window explicitly', () => {
    const rtxDisplay = machine({ ...gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * MIB, Math.round(11.263 * GIB)), drivesDisplay: { value: true, source: 'display-config' } });
    const llamaHeader = { state: 'read' as const, readBytes: 4096, facts: { version: 3, architecture: 'llama', name: 'Llama 3.1 8B', sizeLabel: '8B', quantization: 'Q4_K_M', quantSource: 'header' as const, contextLength: 131072, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, parameters: 8e9, tensorCount: 291, headerBytes: 4096, splitCount: null, kind: null, notes: [] } };
    // Case 1: Llama 3.1 8B without matching SHA on 4080 at 11.263 GiB — 32K is tight, 16K fits plainly -> defaults to 16,384, not blocked, 32K remains selectable & tight
    const llamaFile: LibraryModel = { ...libFile('F:\\Starter', 'Llama-3.1-8B-Q4_K_M.gguf', 4920739200), header: llamaHeader };
    const p1 = planOneClick(fresh(rtxDisplay, { library: library([llamaFile], ['F:\\Starter']), choice: { model: 'file:Llama-3.1-8B-Q4_K_M.gguf', card: 'nvidia-2702' } }));
    expect(p1.state).toBe('offer');
    expect(p1.blocked).toBeUndefined();
    expect(p1.model!.window).toBe(16384);
    expect(p1.model!.windowDefault).toBe(16384);
    expect(p1.model!.windowNeedsChoice).toBeUndefined();
    expect(p1.model!.windows.find((w) => w.tokens === 32768)).toMatchObject({ fits: true, tight: true });

    // Case 2: Small-KV model on the same 4080 where every window from 32K down to 4K is tight -> blocked until the person explicitly selects a tight window
    const smallKvHeader = { state: 'read' as const, readBytes: 4096, facts: { ...llamaHeader.facts, layers: 8, kvHeads: 1, keyLength: 64, valueLength: 64 } };
    const tightOnlyFile: LibraryModel = { ...libFile('F:\\Starter', 'Tight-Only-8B.gguf', Math.round(8.60 * GIB)), header: smallKvHeader };
    const p2 = planOneClick(fresh(rtxDisplay, { library: library([tightOnlyFile], ['F:\\Starter']), choice: { model: 'file:Tight-Only-8B.gguf', card: 'nvidia-2702' } }));
    expect(p2.state).toBe('offer');
    expect(p2.model!.windowNeedsChoice).toBe(true);
    expect(p2.blocked).toMatch(/No window fits .* plainly/i);
    expect(p2.blocked).toMatch(/tight, may spill/i);
    expect(p2.choices.find((c) => c.id === 'file:Tight-Only-8B.gguf')?.windowTight).toBe(true);
    // Once the owner explicitly picks the tight 4,096 window, the block clears and they can proceed
    const p2Explicit = planOneClick(fresh(rtxDisplay, { library: library([tightOnlyFile], ['F:\\Starter']), choice: { model: 'file:Tight-Only-8B.gguf', card: 'nvidia-2702', window: 4096 } }));
    expect(p2Explicit.state).toBe('offer');
    expect(p2Explicit.model!.window).toBe(4096);
    expect(p2Explicit.model!.windowNeedsChoice).toBeUndefined();
    expect(p2Explicit.blocked).toBeUndefined();
  });
});
