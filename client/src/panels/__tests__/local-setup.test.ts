import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { HardwareProfile } from '@shared/local-hardware';
import type { DetectionReport } from '@shared/local-backends';
import type { EngineInstall, EngineRowView, EnginesReport, InstallView } from '@shared/local-engines';
import type { GgufFacts, LibraryModel, LibraryReport, SetView } from '@shared/local-models';
import type { LaunchProfile, LlamaCapabilities, ProfilesReport, ProfileView } from '@shared/local-profiles';
import type { HubLook } from '@shared/local-hub';
import type { CatalogReport } from '@shared/local-catalog';
import { setupSteps, type SetupState } from '@shared/local-setup';
import { SetupStrip, SetupView } from '../LocalSetup';
import { LocalModelsView } from '../LocalModels';
import { StartHere } from '../../workspaces/StartHere';
import { paletteEntries } from '../../workspaces/commands';
import { setModules } from '../../modules';

/**
 * Set up a local model (cockpit plan C7, 2026-11-22): the walk as drawn in each state the shared tests work out, the strip
 * above the tabs in its readings, Start here's row with the module on and off, and the palette's command. Rendered from
 * reports written here; nothing is fetched and nothing runs.
 */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const AT = new Date(Date.now() - 30_000).toISOString();
const card = (id: string, name: string, vendor: 'amd' | 'nvidia', total: number, free: number, integrated = false) => ({
  id, name, vendor, vendorId: null, deviceId: null, driver: null, integrated: { value: integrated, source: 'vulkaninfo' as const },
  dedicatedTotalBytes: { value: total, source: 'dxgi-registry' as const }, dedicatedUsedBytes: { value: total - free, source: 'gpu-counters' as const }, dedicatedFreeBytes: { value: free, source: 'gpu-counters' as const },
});
const HW: HardwareProfile = { at: AT, tookMs: 10, platform: 'win32', gpus: [card('r', 'AMD Radeon AI PRO R9700', 'amd', 31.72 * GIB, 31.7 * GIB), card('n', 'NVIDIA GeForce RTX 4080 SUPER', 'nvidia', 16 * GIB, 11.5 * GIB)], left: [], memory: { totalBytes: { value: 61.5 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] };
const VULKAN_BIN = 'D:\\Engines\\llama-cpp-vulkan\\b12628\\llama-server.exe';
const WINGET_BIN = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\llama-server.exe';
const INSTALL: EngineInstall = { engine: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', kind: 'llama-cpp', route: 'vulkan', tag: 'b12628', dir: 'D:\\Engines\\llama-cpp-vulkan\\b12628', binary: VULKAN_BIN, files: 40, bytes: 90 * MIB, installedAt: AT, assets: [] };
const VULKAN: EngineRowView = { id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', origin: 'shipped', from: 'shipped', kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', licence: 'MIT', verdict: { applies: true, why: 'Needs no particular hardware.' }, route: 'vulkan', source: 'github-release', repo: 'ggml-org/llama.cpp', installable: { ok: true }, installs: [] };
const engines = (over: Partial<EnginesReport> = {}, rows: EngineRowView[] = [VULKAN]): EnginesReport => ({ folder: { path: 'D:\\Engines', freeBytes: 500 * GIB, totalBytes: 1000 * GIB }, engines: rows, detected: [], install: null, catalogFolder: 'D:\\Data\\local-catalog', problems: [], hardwareAt: AT, detectedAt: AT, ...over });
const detection = (where: string[] = []): DetectionReport => ({ at: AT, tookMs: 10, wsl: { present: false, distros: [] }, docker: { present: false, engineRunning: false, containers: [] }, configured: [], probed: [], notes: [], backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', role: 'first', installed: where.length > 0, where, running: false, processes: [], ports: [], install: { line: '', nativeWindows: true } }] });
const facts = (over: Partial<GgufFacts> = {}): GgufFacts => ({ version: 3, architecture: 'qwen3', name: null, sizeLabel: null, parameters: 8e9, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 40960, layers: 36, kvHeads: 8, keyLength: 128, valueLength: 128, tensorCount: 400, headerBytes: 1000, splitCount: null, kind: null, notes: [], ...over });
let n = 0;
const model = (fileName: string, bytes: number, over: Partial<LibraryModel> = {}, f: Partial<GgufFacts> = {}): LibraryModel => ({ id: `m${++n}`, folder: 'D:\\Models', path: `D:\\Models\\${fileName}`, relative: fileName, fileName, format: 'gguf', role: 'model', bytes, parts: { found: 1, expected: null }, modifiedAt: AT, header: { state: 'read', facts: facts(f), readBytes: 1000 }, usedBy: [], ...over });
const library = (models: LibraryModel[] = [], over: Partial<LibraryReport> = {}): LibraryReport => ({ at: AT, tookMs: 5, folders: [{ path: 'D:\\Models', state: 'ok', modelCount: models.length, modelBytes: 0, folderBytes: 0, fileCount: 0, drive: { freeBytes: 400 * GIB, totalBytes: 1000 * GIB }, partials: [] }], models, download: null, notes: [], set: null, ...over });
const QWEN = model('Qwen3-8B-Q4_K_M.gguf', 5 * GIB, {}, { name: 'Qwen3 8B' });
const lp = (over: Partial<LaunchProfile> = {}): LaunchProfile => ({ id: 'abc12345', name: 'Qwen3 8B', backend: 'llama-cpp', executable: VULKAN_BIN, model: QWEN.path, port: 9931, contextTokens: 32768, extraArgs: [], leaveRunning: false, startTimeoutSec: 180, ...over });
const view = (state: ProfileView['state'], over: Partial<ProfileView> = {}): ProfileView => ({ profile: lp(), backendLabel: 'llama.cpp server', startable: true, command: { command: VULKAN_BIN, args: [], env: {}, line: `${VULKAN_BIN} -m ${QWEN.path} --host 127.0.0.1 --port 9931` }, state, since: AT, ...over });
const profiles = (list: ProfileView[] = []): ProfilesReport => ({ profiles: list, backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 }] });
const caps = (specTypes = ['none', 'draft-mtp']): LlamaCapabilities => ({ flags: ['--spec-type'], specTypes, kvTypes: [], loadModes: [], flashAttention: true, at: AT });
const ready = (over: Partial<SetupState> = {}): SetupState => ({ hardware: HW, engines: engines({}, [{ ...VULKAN, installs: [INSTALL] }]), detection: detection([WINGET_BIN]), library: library([QWEN]), profiles: profiles(), ...over });

const draw = (s: SetupState, more: Partial<Parameters<typeof SetupView>[0]> = {}) => renderToStaticMarkup(createElement(SetupView, { plan: setupSteps(s), engines: s.engines, library: s.library, ...more }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
/** One step's markup, from its label to the next step. */
const step = (html: string, i: number) => { const at = html.indexOf(`aria-label="Step ${i}:`); const next = html.indexOf('aria-label="Step ', at + 10); return at < 0 ? '' : html.slice(at, next < 0 ? undefined : next); };

afterEach(() => setModules(undefined));

describe('the walk as drawn: five steps, the current one open', () => {
  it('nothing read: This PC is being read and open; the later steps are their sentence only, faint', () => {
    const html = draw({});
    expect(html).toContain('aria-label="Step 1: This PC, running" aria-current="step"');
    expect(text(step(html, 1))).toContain('Reading this PC\'s hardware…');
    expect(step(html, 2)).toContain('aria-label="Step 2: An engine, later"');
    expect(step(html, 2)).toContain('<span class="ls-says faint">');
    expect(step(html, 2)).not.toContain('ls-body');
    expect(html).toContain('Nothing here is installed, downloaded, saved or started until you press its button');
  });

  it('a reading that failed: Read this PC, the existing fresh read', () => {
    const html = draw({ hardware: null, hardwareError: 'nvidia-smi timed out' });
    expect(text(step(html, 1))).toContain('The hardware could not be read: nvidia-smi timed out');
    expect(step(html, 1)).toContain('>Read this PC</button>');
  });

  it('no engine and no engines folder: the folder form, then C4\'s own Vulkan row with Check, and the line about ROCm and CUDA', () => {
    const html = draw({ hardware: HW, engines: engines({ folder: null }), detection: detection(), library: library(), profiles: profiles() });
    const s2 = step(html, 2);
    expect(s2).toContain('aria-current="step"');
    expect(text(s2)).toContain('First step: choose a folder for the builds Lattice Aspect installs');
    expect(s2).toContain('aria-label="Engine llama.cpp server (Vulkan)"');
    expect(s2).toContain('Check for a newer build');
    expect(text(s2)).toContain('The ROCm and CUDA builds are on the Engines tab: ROCm needs AMD\'s HIP SDK, and the CUDA build has not been run on a real PC yet.');
    expect(text(s2)).toContain('No llama.cpp server is on this PC yet, so the walk suggests the Vulkan build');
    // step 1 is done: its one-line fact and a Show toggle
    expect(text(step(html, 1))).toContain('AMD Radeon AI PRO R9700 · 31.7 GiB, 31.7 GiB free');
    expect(step(html, 1)).toContain('>Show</button>');
  });

  it('with a folder chosen the folder form is not shown again; an install running shows C4\'s own progress', () => {
    const running: InstallView = { id: 'i1', engine: 'llama-cpp-vulkan', engineName: 'llama.cpp server (Vulkan)', state: 'running', step: 'download', steps: [{ step: 'release', state: 'done' }, { step: 'download', state: 'running' }], tag: 'b12628', files: [{ name: 'llama-b12628-bin-win-vulkan-x64.zip', bytes: 37 * MIB, state: 'downloading' }], download: null, startedAt: AT };
    const html = draw({ hardware: HW, engines: engines({ install: running }), detection: detection(), library: library(), profiles: profiles() });
    const s2 = step(html, 2);
    expect(s2).toContain('aria-label="Step 2: An engine, running"');
    expect(s2).not.toContain('First step: choose a folder');
    expect(s2).toContain('aria-label="Install of llama.cpp server (Vulkan)"');
    expect(text(s2)).toContain('Installing: llama.cpp server (Vulkan) b12628');
    expect(s2).toContain('>Cancel</button>');
  });

  it('an empty library with no folder: the library\'s own folder form, nothing to fetch yet', () => {
    const html = draw(ready({ library: library([], { folders: [] }) }));
    const s3 = step(html, 3);
    expect(s3).toContain('aria-label="Add a model folder"');
    expect(text(s3)).toContain('Then a model can be fetched into it here.');
    expect(s3).not.toContain('From Hugging Face');
  });

  it('an empty library with a folder: the honest line, then C3\'s own Hugging Face block', () => {
    const s3 = step(draw(ready({ library: library([]) })), 3);
    expect(text(s3)).toContain('Lattice Aspect suggests no model yet: none has been measured on Windows for this list. A choice marked as fitting one card is a reasonable first pick.');
    expect(s3).toContain('aria-label="From Hugging Face"');
    expect(s3).toContain('>Look</button>');
    expect(s3.indexOf('suggests no model yet')).toBeLessThan(s3.indexOf('From Hugging Face'));
  });

  // starter models (2026-11-22): the catalog's suggestions, and step 4's defaults from a measured profile
  const STARTER_CATALOG: CatalogReport = {
    catalog: {
      engines: [],
      models: [{ id: 'q4', name: 'Qwen3.5 4B (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', source: { kind: 'huggingface', repo: 'unsloth/Qwen3.5-4B-GGUF', revision: 'c'.repeat(40) }, files: [{ path: 'Qwen3.5-4B-Q4_K_M.gguf', role: 'model', bytes: 2740937888, sha256: 'a'.repeat(64) }], origin: 'shipped', from: 'shipped' }],
      profiles: [{ id: 'q4-32k', name: 'Qwen3.5 4B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'q4', hardware: { minVramGiB: 6 }, settings: { contextTokens: 32768, gpuLayers: 999 }, origin: 'shipped', from: 'shipped', verdict: { applies: true, why: '' },
        measured: [{ on: 'AMD Radeon AI PRO R9700 (32 GB), Windows 11', card: { vendor: 'amd', deviceId: '7551' }, at: '2026-11-22', by: 'x', build: 'y', speeds: [{ promptTokens: 9558, prefillTokPerSec: 6464, decodeTokPerSec: 141.1 }] }] }],
    },
    problems: [], folder: '', files: [], hardwareAt: AT,
  };
  const HW_IDS: HardwareProfile = { ...HW, gpus: [{ ...HW.gpus[0]!, deviceId: '7551' }, { ...HW.gpus[1]!, deviceId: '2702' }] };

  it('starter models: an empty library with a folder offers the catalog\'s suggestions in place of the honest line', () => {
    const s3 = step(draw(ready({ hardware: HW_IDS, library: library([]), catalog: STARTER_CATALOG })), 3);
    expect(text(s3)).toContain('Suggested for this PC, from the catalog:');
    expect(s3).toContain('aria-label="Suggested Qwen3.5 4B (Q4_K_M)"');
    expect(text(s3)).toContain('Qwen3.5 4B (Q4_K_M) 2.6 GiB about 141 tokens a second at a 32,768 window , measured on this card fits 32,768 here');
    expect(s3).toContain('aria-label="Download Qwen3.5 4B (Q4_K_M)"');
    expect(s3).not.toContain('suggests no model yet');
    expect(s3).toContain('aria-label="From Hugging Face"');
    expect(s3.indexOf('Suggested for this PC')).toBeLessThan(s3.indexOf('From Hugging Face'));
  });

  it('starter models: a downloaded catalog model\'s server form starts at the largest window that fits, its measured profile\'s window marked in the list', () => {
    const q4 = model('Qwen3.5-4B-Q4_K_M.gguf', 2740937888, {}, { name: 'Qwen3.5 4B', contextLength: 262144 });
    const s4 = step(draw(ready({ hardware: HW_IDS, library: library([q4]), catalog: STARTER_CATALOG, capabilities: caps() })), 4);
    expect(text(s4)).toContain('From the catalog\'s measured profile (Qwen3.5 4B · 32,768 window): speculative decoding starts from it, and the windows it was measured at are marked in the list. The window starts at the largest that fits the card; either can be changed here.');
    expect(s4).toContain('<option value="131072" selected="">131,072 · fits</option>');
    expect(s4).toContain('<option value="262144">262,144 · unlikely to fit</option>');
    expect(s4).toContain('<option value="32768">32,768 · fits · measured on this card · short</option>');
    expect(text(s4)).toContain('-c 131072 -ngl 999');
    expect(s4).toMatch(/<input type="checkbox" disabled=""\/> MTP \(head in the model file\)/);
    // without the catalog the walk picks the largest window that fits, as before
    expect(step(draw(ready({ hardware: HW_IDS, library: library([q4]) })), 4)).not.toContain('From the catalog');
  });

  it('after Look: the choices with their fit words, nothing chosen', () => {
    const sha = 'a'.repeat(64);
    const look: HubLook = { repo: 'unsloth/LFM2.5-1.2B-Instruct-GGUF', revision: 'main', sha: 'f'.repeat(40), gated: false, licence: 'other', fileCount: 3, hardwareAt: AT, notes: [], projectors: [],
      choices: [{ id: 'q4', label: 'Q4_K_M', folder: '', files: [{ path: 'LFM2.5-1.2B-Instruct-Q4_K_M.gguf', bytes: 730 * MIB, sha256: sha }], totalBytes: 730 * MIB, parts: null, offered: true, fit: { estimate: true, verdict: 'one-card', headline: 'The weights fit on AMD Radeon AI PRO R9700.', lines: [], basedOn: [], cannotKnow: [], contextTokens: 8192, contextUnknown: true, needBytes: 730 * MIB } }] };
    const s3 = step(draw(ready({ library: library([]) }), { hub: { look } }), 3);
    expect(s3).toContain('aria-label="Choice Q4_K_M"');
    expect(text(s3)).toContain('Weights fit on one card');
    expect(s3).toContain('Pick a choice to see its set.');
  });

  it('a set downloading: the step waits, with the set\'s own progress', () => {
    const set: SetView = { id: 's1', state: 'running', repo: 'unsloth/x', revision: 'a'.repeat(40), from: "Hugging Face's file list", folder: 'D:\\Models', dir: 'D:\\Models\\unsloth--x', files: [{ path: 'x.gguf', bytes: GIB, sha256: 'a'.repeat(64), state: 'downloading' }], current: 0, totalBytes: GIB, doneBytes: 100 * MIB, startedAt: AT };
    const s3 = step(draw(ready({ library: library([], { set }) })), 3);
    expect(s3).toContain('aria-label="Step 3: A model, running"');
    expect(text(s3)).toContain('Downloading the set: unsloth/x · file 1 of 1');
  });

  it('several models that fit: a radio each, none chosen; one that does not fit named faintly', () => {
    const gemma = model('Gemma-4B-Q4_K_M.gguf', 3 * GIB, {}, { name: 'Gemma 4B' });
    const huge = model('Huge-Q4_K_M.gguf', 220 * GIB, {}, { name: 'Huge 400B' });
    const s3 = step(draw(ready({ library: library([QWEN, gemma, huge]) })), 3);
    expect(s3).toContain('role="radiogroup" aria-label="Models that fit a card"');
    expect(s3).toContain('aria-label="Model Qwen3 8B"');
    expect(s3).toContain('aria-label="Model Gemma 4B"');
    expect(s3).not.toContain('checked=""');
    expect(text(s3)).toContain('Unlikely to fit a card: Huge 400B (220 GiB).');
    expect(text(s3)).toContain('2 models in the library fit a card: pick the one the server will run.');
  });

  it('the server step\'s short form: name, the first free port, the card left to the build, the window, MTP off with why, the projector, the command', () => {
    const s4 = step(draw(ready()), 4);
    expect(s4).toContain('aria-current="step"');
    expect(s4).toContain('aria-label="A server for this model"');
    expect(s4).toContain('value="Qwen3 8B"');
    expect(s4).toContain('value="9931"');
    expect(s4).toContain('value="Left to the build"');
    expect(s4).toContain('>Discover devices</button>');
    expect(text(s4)).toContain('40,960 · fits');
    expect(text(s4)).toContain('An estimate: Likely to fit on AMD Radeon AI PRO R9700');
    expect(text(s4)).toContain('Speculative decoding is off: what this build can do has not been read yet. Every layer goes on the card.');
    expect(s4).toMatch(/<input type="checkbox" disabled=""\/> MTP \(head in the model file\)/);
    expect(text(s4)).toContain('No vision projector is beside the model, so image input stays off.');
    expect(text(s4)).toContain(`-m ${QWEN.path} --host 127.0.0.1 --port 9931 -c 40960 -ngl 999 --alias qwen3-8b`);
    expect(s4).toContain('>Save this profile</button>');
    expect(s4).toContain('>Change more settings</button>');
  });

  it('with the build\'s devices read, the card is chosen from them; with MTP in the build and the file, it is on', () => {
    const mtp = model('Qwen3.8-27B-Q6_K-MTP.gguf', 21 * GIB, {}, { name: 'Qwen 27B', contextLength: 32768 });
    const devices = { executable: VULKAN_BIN, devices: [{ id: 'Vulkan0', name: 'NVIDIA GeForce RTX 4080 SUPER', totalMiB: 16376, freeMiB: 15000 }, { id: 'Vulkan1', name: 'AMD Radeon AI PRO R9700', totalMiB: 32624, freeMiB: 31707 }] };
    const s4 = step(draw(ready({ library: library([mtp]), capabilities: caps(), devices: devices.devices }), { devices }), 4);
    expect(s4).toContain('<option value="Vulkan1" selected="">Vulkan1 · AMD Radeon AI PRO R9700 · 31.9 GiB</option>');
    expect(text(s4)).toContain('Vulkan1 · AMD Radeon AI PRO R9700: the card with the most free memory that the model fits.');
    expect(s4).toMatch(/<input type="checkbox" checked=""\/> MTP \(head in the model file\)/);
    expect(text(s4)).toContain('--device Vulkan1');
    expect(text(s4)).toContain('--spec-type draft-mtp');
    expect(s4).toContain('>Discover devices again</button>');
  });

  it('a saved profile: stopped offers Start; starting waits; failed shows its last lines and Try again', () => {
    const stopped = step(draw(ready({ profiles: profiles([view('stopped')]) })), 4);
    expect(stopped).toContain('aria-label="Server Qwen3 8B"');
    expect(stopped).toContain('>Start</button>');
    expect(text(stopped)).toContain(`Command: ${VULKAN_BIN} -m ${QWEN.path}`);
    const starting = step(draw(ready({ profiles: profiles([view('starting')]) })), 4);
    expect(starting).toContain('aria-label="Step 4: A server, running"');
    expect(starting).toContain('ag-spinner');
    expect(starting).not.toContain('>Start</button>');
    const failed = step(draw(ready({ profiles: profiles([view('failed', { lines: ['error: out of memory'] })]) })), 4);
    expect(failed).toContain('>Try again</button>');
    expect(failed).toContain('aria-label="Last lines of its log">error: out of memory</pre>');
  });

  it('a running server: step 5 is open with Start a Local agent and where a team is given it; the done steps are their facts', () => {
    const html = draw(ready({ profiles: profiles([view('running', { servedWindow: 32768, endpointId: 'profile-abc12345' })]) }));
    const s5 = step(html, 5);
    expect(s5).toContain('aria-current="step"');
    expect(s5).toContain('>Start a Local agent on this server</button>');
    expect(text(s5)).toContain('New agent opens with Local · Strata, Qwen3 8B and its model chosen; you write the first message and click Start there.');
    expect(text(s5)).toContain('open that team\'s Team panel, add a teammate with Local, and choose this agent as its existing conversation');
    expect(text(step(html, 4))).toContain('Qwen3 8B is running on 127.0.0.1:9931, serving a 32,768 tokens window.');
    for (const i of [1, 2, 3, 4]) expect(step(html, i)).toContain('>Show</button>');
    // a linked server is done too
    expect(step(draw(ready({ profiles: profiles([view('linked')]) })), 5)).toContain('>Start a Local agent on this server</button>');
  });

  it('a done step shown: This PC says which engine the walk uses and why; An engine names the others', () => {
    const html = draw(ready(), { shown: ['pc', 'engine'] });
    expect(text(step(html, 1))).toContain('The walk uses llama.cpp b12628 (Vulkan), installed by Lattice Aspect: the Vulkan build runs AMD, NVIDIA and Intel cards with nothing else installed.');
    expect(step(html, 1)).toContain('>Hide</button>');
    expect(text(step(html, 2))).toContain(`Also on this PC: llama.cpp server found at ${WINGET_BIN}.`);
  });

  it('a report that could not be read is said at the top; a button\'s refusal under its step', () => {
    const html = draw(ready(), { errors: ['The launch profiles could not be read: boom'], error: { step: 'server', text: '127.0.0.1:9931 is already in use by another program.' } });
    expect(html).toContain('<p class="sy-warn tiny" role="alert">The launch profiles could not be read: boom</p>');
    expect(step(html, 4)).toContain('<p class="sy-bad tiny" role="alert">127.0.0.1:9931 is already in use by another program.</p>');
  });

  it('R2: Step 4 labels a tight window "tight, may spill" in the dropdown and highlights tight-only notes with sy-warn', () => {
    const rtxHw: HardwareProfile = {
      ...HW,
      gpus: [{ id: 'nv', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 16376 * 1024 ** 2, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: Math.round(4.42 * GIB), source: 'nvidia-smi' }, dedicatedFreeBytes: { value: Math.round(11.263 * GIB), source: 'nvidia-smi' } }],
    };
    const llama: LibraryModel = {
      ...QWEN, id: 'llama8b', fileName: 'Llama-3.1-8B-Q4_K_M.gguf', relative: 'Llama-3.1-8B-Q4_K_M.gguf', path: 'D:\\Models\\Llama-3.1-8B-Q4_K_M.gguf', bytes: 4920739200,
      header: { state: 'read', readBytes: 4096, facts: { version: 3, architecture: 'llama', name: 'Llama 3.1 8B', sizeLabel: '8B', quantization: 'Q4_K_M', quantSource: 'header', contextLength: 131072, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, parameters: 8e9, tensorCount: 291, headerBytes: 4096, splitCount: null, kind: null, notes: [] } },
    };
    const s4 = step(draw(ready({ hardware: rtxHw, library: library([llama]) })), 4);
    expect(s4).toContain('32,768 · tight, may spill');
    expect(s4).toContain('16,384 · fits');
  });

  it('D1: Step 4 leaves Window unset and disables Save when even 4,096 is tight (8.3 GiB on 4080 @ 11.26 GiB free)', () => {
    const rtxHw: HardwareProfile = {
      ...HW,
      gpus: [{ id: 'nv', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 16376 * 1024 ** 2, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: Math.round(4.42 * GIB), source: 'nvidia-smi' }, dedicatedFreeBytes: { value: Math.round(11.26 * GIB), source: 'nvidia-smi' } }],
    };
    const tight83: LibraryModel = {
      ...QWEN, id: 'tight83', fileName: 'Llama-8.3G.gguf', relative: 'Llama-8.3G.gguf', path: 'D:\\Models\\Llama-8.3G.gguf', bytes: Math.round(8.3 * GIB),
      header: { state: 'read', readBytes: 4096, facts: { version: 3, architecture: 'llama', name: 'Llama 8.3G', sizeLabel: '8B', quantization: 'Q6_K', quantSource: 'header', contextLength: 131072, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, parameters: 8e9, tensorCount: 291, headerBytes: 4096, splitCount: null, kind: null, notes: [] } },
    };
    const s4 = step(draw(ready({ hardware: rtxHw, library: library([tight83]), chosenModel: tight83.id })), 4);
    expect(s4).toContain('Choose a window — none fits plainly');
    expect(s4).toContain('4,096 · tight, may spill · short');
    expect(s4).toContain('No window fits your NVIDIA GeForce RTX 4080 SUPER plainly; only 4,096 tokens fits, and it is tight, may spill');
    expect(s4).toContain('No window is set yet: choose a window above to save this profile, or choose a smaller model.');
    expect(s4).not.toContain('Command:');
    expect(s4).toMatch(/<button type="submit" class="btn sm primary" disabled="">Save this profile<\/button>/);
  });
});

describe('the strip above the tabs', () => {
  const strip = (props: Parameters<typeof SetupStrip>[0]) => text(renderToStaticMarkup(createElement(SetupStrip, props)));
  it('invites a newcomer, says what is set up (running or not), and goes back from the walk', () => {
    expect(strip({ walk: false, summary: null })).toBe(' New here? Set up a local model step by step. Open the steps ');
    expect(strip({ walk: false, summary: { server: 'Qwen3 8B', model: 'Qwen3 8B', running: true } })).toBe(' A local model is set up: Qwen3 8B is running Qwen3 8B. Open the steps ');
    expect(strip({ walk: false, summary: { server: 'Qwen3 8B', model: 'Qwen3 8B', running: false } })).toBe(' A local model is set up: Qwen3 8B is not running Qwen3 8B. Open the steps ');
    expect(strip({ walk: true, summary: null })).toContain('Back to the tabs');
  });

  it('stands above the tabs; the walk is shown in place of a tab\'s content, no tab pressed', () => {
    const html = renderToStaticMarkup(createElement(LocalModelsView, { tab: 'setup', profile: HW, strip: createElement('p', { className: 'ls-strip' }, 'STRIP'), setup: createElement('p', null, 'THE WALK'), engines: createElement('p', null, 'ENGINES PART') }));
    expect(html.indexOf('STRIP')).toBeLessThan(html.indexOf('role="tablist"'));
    expect(html).toContain('THE WALK');
    expect(html).not.toContain('ENGINES PART');
    expect(html).not.toContain('aria-selected="true"');
    expect(html).not.toContain('Graphics cards');
    const hw = renderToStaticMarkup(createElement(LocalModelsView, { tab: 'hardware', profile: HW, setup: createElement('p', null, 'THE WALK') }));
    expect(hw).not.toContain('THE WALK');
  });
});

describe('Start here and the palette', () => {
  it('Start here offers Run a model on this PC while Local models is on, and not when it is off', () => {
    const on = renderToStaticMarkup(createElement(StartHere, { onOpenSetup: () => undefined }));
    expect(on).toContain('aria-label="On this PC"');
    expect(text(on)).toContain('Run a model on this PC Step by step: check this PC, pick an engine and a model that fits, start a server, then talk to it as a Local agent.');
    setModules([{ id: 'local-models', label: 'Local models', on: false, wired: true }]);
    expect(renderToStaticMarkup(createElement(StartHere, { onOpenSetup: () => undefined }))).not.toContain('Run a model on this PC');
  });

  it('the palette has Set up a local model while the module is on, naming the registry command', () => {
    const input = { workspaces: [{ id: 'ws_a', name: 'Alpha', projectId: null }], activeId: 'ws_a', snapshots: [], history: { canUndo: false, canRedo: false }, closed: [], presets: [], starts: [], projects: [], servers: [], panelTypes: [], isMain: true, arrangement: 'landscape' as const, hasActivePanel: false, windowOf: () => undefined };
    expect(paletteEntries({ ...input, localModels: true }).find((e) => e.cmd === 'local.setup')).toMatchObject({ label: 'Set up a local model', group: 'Tools', disabled: false });
    expect(paletteEntries({ ...input, localModels: false }).some((e) => e.cmd === 'local.setup')).toBe(false);
  });
});
