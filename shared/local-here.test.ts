import { describe, expect, it } from 'vitest';
import { hereCard, hereRows, hereSummary, hereWindow, profileStateWords } from './local-here.js';
import { WINDOW_REQUIRED, displayCardName } from './local-profiles.js';
import type { CatalogReport } from './local-catalog.js';
import type { GpuFact, HardwareProfile } from './local-hardware.js';
import type { LibraryModel, LibraryReport } from './local-models.js';
import type { ProfileView, ProfilesReport } from './local-profiles.js';

/** On this PC (2026-11-25): every downloaded model as a row with its state, from the library, the launch profiles, the catalog
 * and the local team as the panel reads them. */

const GIB = 1024 ** 3, AT = '2026-11-25T10:00:00.000Z';
const card = (id: string, name: string, free: number): GpuFact => ({ id, name, vendor: 'nvidia', vendorId: null, deviceId: id, driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: (16 - free) * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: free * GIB, source: 'gpu-counters' } });
const hw = (gpus: GpuFact[]): HardwareProfile => ({ at: AT, tookMs: 1, platform: 'win32', gpus, left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] });
const ONE = hw([card('n', 'NVIDIA GeForce RTX 4080 SUPER', 14)]), TWO = hw([card('n', 'NVIDIA GeForce RTX 4080 SUPER', 14), card('a', 'AMD Radeon AI PRO R9700', 31)]);
const model = (file: string, gib: number): LibraryModel => ({ id: file, folder: 'C:\\M', path: `C:\\M\\${file}`, relative: file, fileName: file, format: 'gguf', role: 'model', bytes: Math.round(gib * GIB), parts: { found: 1, expected: null }, modifiedAt: AT, header: null, usedBy: [] });
const library = (...models: LibraryModel[]): LibraryReport => ({ at: AT, tookMs: 1, folders: [], models, download: null, notes: [], set: null });
const view = (file: string, state: ProfileView['state'], over: Partial<ProfileView['profile']> = {}, more: Partial<ProfileView> = {}): ProfileView => ({
  profile: { id: `p-${file.slice(0, 4)}`, name: file, backend: 'llama-cpp', executable: 'C:\\E\\llama-server.exe', model: `C:\\M\\${file}`, port: 9931, extraArgs: [], leaveRunning: false, startTimeoutSec: 180, ...over },
  backendLabel: 'llama.cpp server', startable: true, command: { command: 'x', args: [], env: {}, line: 'x' }, state, modelBytes: 5 * GIB, ...more,
});
const profiles = (...v: ProfileView[]): ProfilesReport => ({ profiles: v, backends: [] });
const CATALOG = { catalog: { engines: [], profiles: [], models: [{ id: 'q9', name: 'Qwen3.5 9B (Q4_K_M)', kind: 'text', source: { kind: 'huggingface', repo: 'unsloth/Qwen3.5-9B-GGUF', revision: 'c'.repeat(40) }, files: [{ path: 'Qwen3.5-9B-Q4_K_M.gguf', role: 'model', bytes: Math.round(5.3 * GIB), sha256: 'a'.repeat(64) }], origin: 'shipped', from: 'shipped' }] }, problems: [], folder: '', files: [], hardwareAt: null } as unknown as CatalogReport;

describe('On this PC is the truth about this PC (review of 2026-11-25, M1, M2, L7, L10)', () => {
  const linked = (state: ProfileView['state']): ProfileView => ({ profile: { id: 'lmstudio1', name: 'LM Studio', backend: 'lm-studio', model: 'qwen3-8b', port: 1234, extraArgs: [], leaveRunning: false, startTimeoutSec: 60 }, backendLabel: 'LM Studio', startable: false, state });
  it('three kinds of row: a library file with its profile, a profile whose model is outside the library, and a linked server', () => {
    const lib = view('In-Lib.gguf', 'stopped', { contextTokens: 32768 });
    const outside = view('Elsewhere-9B.gguf', 'running', { model: 'E:\\Other\\Elsewhere-9B.gguf', contextTokens: 65536 }, { endpointId: 'profile-p-Else' });
    const rows = hereRows({ library: library(model('In-Lib.gguf', 5)), profiles: profiles(lib, outside, linked('linked')), hardware: ONE });
    expect(rows.map((r) => [r.name, r.source, r.says])).toEqual([
      ['Elsewhere-9B.gguf', 'outside', 'Running'],
      ['LM Studio', 'linked', 'Linked: answering'],
      ['In-Lib', 'library', 'Set up, not running'],
    ]);
    const [o, l] = rows;
    expect(o).toMatchObject({ outside: 'Its model file is outside the library folders: E:\\Other\\Elsewhere-9B.gguf', stop: true, remove: { ok: false } });
    // a linked server: no Start, no Stop, never "stop it first"; it says where it is managed, and its record can be removed (asked)
    expect(l!.start).toBeUndefined();
    expect(l!.stop).toBeUndefined();
    expect(l!.managed).toBe('Lattice Aspect only links to LM Studio at 127.0.0.1:1234; start and stop it in LM Studio itself.');
    expect(l!.remove).toEqual({ ok: true, asks: 'Remove its launch profile? LM Studio itself is not touched.' });
    expect(hereSummary(rows).line).toBe('2 models and 1 linked server on this PC · 2 running · 1 set up, not running');
  });

  it('a PC with only linked servers is not "nothing on this PC": the list has them, and so the default tab is On this PC', () => {
    const rows = hereRows({ library: library(), profiles: profiles(linked('stopped')) });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'linked', says: 'Linked: not answering at its last check', signal: 'none' });
    expect(hereSummary(rows).line).toBe('1 linked server on this PC · none running');
  });

  it('a server something else started on a profile\'s port: no Stop, said where to stop it, and Remove is not refused with "stop it first"', () => {
    const [r] = hereRows({ library: library(model('A.gguf', 5)), profiles: profiles(view('A.gguf', 'linked')), hardware: ONE });
    expect(r).toMatchObject({ says: 'Running (not started by Lattice Aspect)', remove: { ok: true } });
    expect(r!.stop).toBeUndefined();
    expect(r!.managed).toMatch(/Something other than Lattice Aspect started it on 127\.0\.0\.1:9931; stop it where it was started\./);
  });

  it('one set of state words (M2): every profile state, the same for On this PC and Recommended', () => {
    expect((['running', 'linked', 'starting', 'stopping', 'failed', 'stopped'] as const).map((state) => profileStateWords({ state, startable: true }).says)).toEqual(['Running', 'Running (not started by Lattice Aspect)', 'Starting', 'Stopping', 'Did not start', 'Set up, not running']);
    expect(profileStateWords({ state: 'stopped', startable: false }).says).toBe('Linked: not answering at its last check');
  });

  it('the live device listing wins over a saved card name (L10); the saved name is the fallback', () => {
    const v = view('A.gguf', 'stopped', { devices: 'Vulkan1', cardName: 'AMD Radeon AI PRO R9700' }, { deviceNames: [{ id: 'Vulkan1', name: 'NVIDIA GeForce RTX 4080 SUPER' }] });
    expect(hereCard(v, TWO)).toBe('on your NVIDIA GeForce RTX 4080 SUPER');
    expect(hereCard({ ...v, deviceNames: undefined }, TWO)).toBe('on your AMD Radeon AI PRO R9700');
  });
});

describe('On this PC: the rows', () => {
  it('two models in different states read apart: the running one first, with its card, window and who uses it; the other only downloaded', () => {
    const run = view('Qwen3.5-9B-Q4_K_M.gguf', 'running', { contextTokens: 131072 }, { servedWindow: 131072, endpointId: 'profile-p-Qwen' });
    const rows = hereRows({ library: library(model('Other-7B-Q8_0.gguf', 7.4), model('Qwen3.5-9B-Q4_K_M.gguf', 5.3)), profiles: profiles(run), catalog: CATALOG, hardware: ONE, team: [{ endpoint: 'profile-p-Qwen', id: 'x', key: 'k', title: 'Qwen helper' }, { endpoint: 'profile-other', id: 'y', key: 'k', title: 'Not this one' }] });
    expect(rows.map((r) => [r.name, r.says, r.signal])).toEqual([['Qwen3.5 9B', 'Running', 'ok'], ['Other-7B-Q8_0', 'Downloaded, not set up', 'none']]);
    expect(rows[0]).toMatchObject({ file: 'Qwen3.5-9B-Q4_K_M.gguf', card: 'on your RTX 4080 SUPER', window: '131,072 tokens, as the server reports', users: ['Qwen helper'], stop: true });
    expect(rows[0]!.start).toBeUndefined();
    // a model with no launch profile: no card, no window, no number made up
    expect(rows[1]).toMatchObject({ users: [] });
    expect(rows[1]!.card).toBeUndefined();
    expect(rows[1]!.window).toBeUndefined();
    expect(rows[1]!.profile).toBeUndefined();
    expect(hereSummary(rows).line).toBe('2 models on this PC · 1 running · 1 not set up');
  });

  it('set up, not running: Start, with the window its profile sets; one that cannot start says why', () => {
    const [r] = hereRows({ library: library(model('A.gguf', 5)), profiles: profiles(view('A.gguf', 'stopped', { contextTokens: 65536 })), hardware: ONE });
    expect(r).toMatchObject({ says: 'Set up, not running', signal: 'info', start: { ok: true }, window: '65,536 tokens, as its launch profile sets' });
    expect(r!.stop).toBeUndefined();
    const [bad] = hereRows({ library: library(model('A.gguf', 5)), profiles: profiles(view('A.gguf', 'stopped', { contextTokens: 32768 }, { command: undefined, commandProblem: 'the model file is missing' })), hardware: ONE });
    expect(bad!.start).toEqual({ ok: false, why: 'Its command cannot be built: the model file is missing' });
    expect(hereSummary([r!]).line).toBe('1 model on this PC · none running · 1 set up, not running');
  });

  it('the card is said only as the saved profile says it; the window never defaults', () => {
    const v = (over: Partial<ProfileView['profile']>, more: Partial<ProfileView> = {}) => view('A.gguf', 'stopped', over, more);
    // on a PC with two cards (2026-11-25): the display-only card name the one-press setup and the walk save with a profile
    expect(hereCard(v({ cardName: 'AMD Radeon AI PRO R9700', devices: 'Vulkan1' }), TWO)).toBe('on your AMD Radeon AI PRO R9700');
    // the owner's own card tag reads as it did before
    expect(hereCard(v({ card: 'R9700', devices: 'Vulkan1' }), TWO)).toBe('on the R9700');
    // an untagged profile whose device the build's list, already read in this run, names: the card, by this PC's reading
    expect(hereCard(v({ devices: 'Vulkan1' }, { deviceNames: [{ id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700 (RADV GFX1201)' }] }), TWO)).toBe('on your AMD Radeon AI PRO R9700');
    expect(hereCard(v({ devices: 'Vulkan0,Vulkan1' }, { deviceNames: [{ id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER' }, { id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700' }] }), TWO)).toBe('split across your NVIDIA GeForce RTX 4080 SUPER and AMD Radeon AI PRO R9700');
    // an untagged profile with no listing kept: the device as the profile names it
    expect(hereCard(v({ devices: 'Vulkan1' }), TWO)).toBe('on Vulkan1 (the device its launch profile names)');
    expect(hereCard(v({ devices: 'Vulkan0,Vulkan1' }), TWO)).toBe('split across Vulkan0 and Vulkan1');
    expect(hereCard(v({ devices: 'Vulkan0' }), ONE)).toBe('on your RTX 4080 SUPER');
    expect(hereCard(v({}), TWO)).toBe('on the card its program picks (its launch profile names none)');
    // an old llama.cpp profile with no window (the estimator's window rule): no window line made up; it needs one, no Start
    expect(hereWindow(v({}))).toBeUndefined();
    const [old] = hereRows({ library: library(model('A.gguf', 5)), profiles: profiles(view('A.gguf', 'stopped', {}, { command: undefined, commandProblem: WINDOW_REQUIRED })), hardware: ONE });
    expect(old!.needs).toMatch(/^It needs a window before it can start/);
    expect(old!.start).toBeUndefined();
    expect(old!.says).toBe('Set up, not running');
    // an Ollama profile without a window starts as before: Ollama chooses its own
    const ollama = view('qwen3:8b', 'stopped', { backend: 'ollama', model: 'qwen3:8b', executable: 'C:\\O\\ollama.exe' }, { backendLabel: 'Ollama' });
    expect(hereWindow(ollama)).toBe('the window Ollama chooses (its launch profile sets none)');
    const [oRow] = hereRows({ library: library(), profiles: profiles(ollama), hardware: ONE });
    expect(oRow!.needs).toBeUndefined();
    expect(oRow!.start).toEqual({ ok: true });
    // the name saved: the reading's name, marks dropped, at most 80 characters
    expect(displayCardName('AMD Radeon(TM) AI PRO R9700')).toBe('AMD Radeon AI PRO R9700');
    expect(displayCardName('NVIDIA GeForce RTX 4080 SUPER')).toBe('NVIDIA GeForce RTX 4080 SUPER');
    expect(displayCardName('x'.repeat(100))).toHaveLength(80);
    // a served window counts only while it runs
    expect(hereWindow(view('A.gguf', 'stopped', { contextTokens: 32768 }, { servedWindow: 131072 }))).toBe('32,768 tokens, as its launch profile sets');
  });

  it('a linked server is running but not Lattice Aspect\'s to stop; a failed start says what it said; nothing at all is no rows', () => {
    const [linked] = hereRows({ library: library(model('A.gguf', 5)), profiles: profiles(view('A.gguf', 'linked')), hardware: ONE });
    expect(linked).toMatchObject({ state: 'running', says: 'Running (not started by Lattice Aspect)' });
    expect(linked!.stop).toBeUndefined();
    const [failed] = hereRows({ library: library(model('A.gguf', 5)), profiles: profiles(view('A.gguf', 'failed', { contextTokens: 32768 }, { detail: 'It ended with exit code 1.' })), hardware: ONE });
    expect(failed).toMatchObject({ says: 'Did not start', signal: 'danger', detail: 'It ended with exit code 1.', start: { ok: true } });
    expect(hereRows({ library: library(), profiles: profiles() })).toEqual([]);
    // a projector and an unfinished split file are not models of their own
    const proj = { ...model('mmproj-A.gguf', 0.8), role: 'projector' as const }, part = { ...model('B-00001-of-00002.gguf', 5), parts: { found: 1, expected: 2 } };
    expect(hereRows({ library: library(proj, part), profiles: profiles() })).toEqual([]);
  });
});
