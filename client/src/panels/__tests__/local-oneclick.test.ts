import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { judgeCatalog, linkCatalog, validateCatalogFile, type CatalogReport } from '@shared/local-catalog';
import type { GpuFact, HardwareProfile } from '@shared/local-hardware';
import type { EnginesReport } from '@shared/local-engines';
import type { DetectionReport } from '@shared/local-backends';
import type { LibraryReport } from '@shared/local-models';
import type { ProfilesReport, ProfileView } from '@shared/local-profiles';
import { oneClickFolders, planOneClick, type OneClickChoice, type OneClickReport, type OneClickRunView } from '@shared/local-oneclick';
import { OneClickCard, recommendedStatus, windowLine, type CardProps } from '../LocalOneClick';
import { hereRows } from '@shared/local-here';
import { LocalModelsView, placeOf, type LocalPlace } from '../LocalModels';

/** The one-click setup's card (2026-11-22): each state drawn from a plan the shared planner made on stand-in reports. */

const GIB = 1024 ** 3, MIB = 1024 ** 2;
const AT = '2026-11-22T10:00:00.000Z';
const HOME = 'C:\\Users\\you';
const SHA = 'a'.repeat(64), REV = 'c'.repeat(40);
const ON_N = { on: 'NVIDIA GeForce RTX 4080 SUPER (16 GB), Windows 11', card: { vendor: 'nvidia', deviceId: '2702' }, at: '2026-11-22', by: 'Lattice Aspect\'s own measurement', build: 'llama.cpp build 12395 (winget, Vulkan)' };
/** Two starter models as the shipped catalog has them (the fields the plan reads). */
const CATALOG = {
  version: 1,
  engines: [{ id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'github-release', repo: 'ggml-org/llama.cpp', asset: 'llama-{tag}-bin-win-vulkan-x64.zip' } } }],
  models: [
    { id: 'q9', name: 'Qwen3.5 9B (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', source: { kind: 'huggingface', repo: 'unsloth/Qwen3.5-9B-GGUF', revision: REV }, files: [{ path: 'Qwen3.5-9B-Q4_K_M.gguf', role: 'model', bytes: 5680522464, sha256: SHA }] },
    { id: 'oss', name: 'gpt-oss 20B (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', source: { kind: 'huggingface', repo: 'unsloth/gpt-oss-20b-GGUF', revision: REV }, files: [{ path: 'gpt-oss-20b-Q4_K_M.gguf', role: 'model', bytes: 11624759488, sha256: SHA }] },
  ],
  profiles: [
    { id: 'q9-32k', name: 'Qwen3.5 9B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'q9', hardware: { minVramGiB: 8 }, settings: { contextTokens: 32768, gpuLayers: 999 }, measured: { ...ON_N, servedWindow: 32768, vramGiB: 6.0, speeds: [{ promptTokens: 9558, decodeTokPerSec: 88.5 }] } },
    { id: 'oss-8k', name: 'gpt-oss 20B · 8,192 window', engine: 'llama-cpp-vulkan', model: 'oss', hardware: { minVramGiB: 14 }, settings: { contextTokens: 8192, gpuLayers: 999 }, measured: { ...ON_N, servedWindow: 8192, vramGiB: 10.8, speeds: [{ promptTokens: 1615, decodeTokPerSec: 176.2 }] } },
  ],
};
const NV16: HardwareProfile = {
  at: AT, tookMs: 1, platform: 'win32', left: [], routes: [], sources: [], notes: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } },
  gpus: [{ id: 'n', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: null, deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, dedicatedTotalBytes: { value: 16376 * MIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 2 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 14 * GIB, source: 'gpu-counters' } } as GpuFact],
};
const catalog = (hw: HardwareProfile | null): CatalogReport => ({ catalog: judgeCatalog(linkCatalog([{ origin: 'shipped', source: 'shipped', catalog: validateCatalogFile(CATALOG, 'shipped').catalog }]).catalog, hw), problems: [], folder: 'D:\\Data\\local-catalog', files: [], hardwareAt: hw?.at ?? null });
const ENGINES: EnginesReport = { folder: null, engines: [{ id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', origin: 'shipped', from: 'shipped', kind: 'llama-cpp', homepage: '', verdict: { applies: true, why: '' }, route: 'vulkan', source: 'github-release', installable: { ok: true }, installs: [] }], detected: [], install: null, catalogFolder: '', problems: [], hardwareAt: AT, detectedAt: AT };
const LIBRARY: LibraryReport = { at: AT, tookMs: 1, folders: [], models: [], download: null, notes: [], set: null };
const view = (state: ProfileView['state'], over: Partial<ProfileView> = {}): ProfileView => ({ profile: { id: 'abc12345', name: 'gpt-oss-20b', backend: 'llama-cpp', executable: 'C:\\E\\llama-server.exe', model: 'C:\\M\\gpt-oss-20b-Q4_K_M.gguf', port: 9931, contextTokens: 8192, extraArgs: [], leaveRunning: false, startTimeoutSec: 180 }, backendLabel: 'llama.cpp server', startable: true, command: { command: 'x', args: [], env: {}, line: 'x' }, state, modelBytes: 11624759488, ...over });
const profiles = (list: ProfileView[] = []): ProfilesReport => ({ profiles: list, backends: [] });

/** A report as GET /api/local/oneclick answers it, for a 16 GiB NVIDIA card with nothing set up. */
const report = (over: { hw?: HardwareProfile | null; free?: number | null; profiles?: ProfilesReport; choice?: OneClickChoice; run?: OneClickRunView | null; library?: LibraryReport; detection?: DetectionReport | null; ownProfile?: string } = {}): OneClickReport => {
  const hw = over.hw === undefined ? NV16 : over.hw;
  const library = over.library ?? LIBRARY;
  const folders = oneClickFolders({ home: HOME, library, engines: ENGINES, ...(over.choice ? { choice: over.choice } : {}) });
  const free = over.free === undefined ? 400 * GIB : over.free;
  const plan = planOneClick({ hardware: hw, catalog: catalog(hw), engines: ENGINES, detection: over.detection ?? null, library, profiles: over.profiles ?? profiles(), folders, space: { models: { path: folders.models, read: HOME, drive: 'C:', freeBytes: free }, engines: { path: folders.engines, read: HOME, drive: 'C:', freeBytes: free } }, ...(over.choice ? { choice: over.choice } : {}), ...(over.ownProfile ? { ownProfile: over.ownProfile } : {}) });
  return { plan, run: over.run ?? null };
};
const WINGET = 'C:\\Users\\you\\AppData\\Local\\Microsoft\\WinGet\\Packages\\ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe\\llama-server.exe';
const FOUND: DetectionReport = { at: AT, tookMs: 1, wsl: { present: false, distros: [] }, docker: { present: false, engineRunning: false, containers: [] }, configured: [], probed: [], notes: [],
  backends: [{ kind: 'llama-cpp', label: 'llama.cpp server', role: 'first', installed: true, where: [WINGET], running: false, processes: [], ports: [], install: { line: '', nativeWindows: true }, managed: [] }] };
/** The library with the 9B's file already in it. */
const HAS_9B: LibraryReport = { ...LIBRARY, folders: [{ path: 'D:\\Models', state: 'ok', modelCount: 1, modelBytes: 0, folderBytes: 0, fileCount: 1, drive: { freeBytes: 400 * GIB, totalBytes: 1000 * GIB }, partials: [] }],
  models: [{ id: 'q9', folder: 'D:\\Models', path: 'D:\\Models\\Qwen3.5-9B-Q4_K_M.gguf', relative: 'Qwen3.5-9B-Q4_K_M.gguf', fileName: 'Qwen3.5-9B-Q4_K_M.gguf', format: 'gguf', role: 'model', bytes: 5680522464, parts: { found: 1, expected: null }, modifiedAt: AT, header: null, usedBy: [] }] };
const card = (p: CardProps) => renderToStaticMarkup(createElement(OneClickCard, p));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const run = (over: Partial<OneClickRunView> = {}): OneClickRunView => ({
  id: 'r1', state: 'running', step: 'model', model: { id: 'oss', name: 'gpt-oss 20B' }, folders: { models: `${HOME}\\Lattice Aspect\\models`, engines: `${HOME}\\Lattice Aspect\\engines` }, facts: {}, startedAt: AT,
  steps: [
    { id: 'folders', state: 'done', detail: `Made ${HOME}\\Lattice Aspect\\models and ${HOME}\\Lattice Aspect\\engines.` },
    { id: 'engine', state: 'done', detail: 'Installed llama.cpp b12628.' },
    { id: 'model', state: 'running', progress: { doneBytes: 4 * GIB, totalBytes: 11624759488, what: 'gpt-oss-20b-Q4_K_M.gguf' } },
    { id: 'profile', state: 'waiting' }, { id: 'start', state: 'waiting' }, { id: 'connect', state: 'waiting' },
  ],
  ...over,
});

describe('the card before the press', () => {
  it('a fresh PC: what one click does, in plain words, with the speed and its source, the sizes, the space, the folder, and Set it up', () => {
    const html = card({ report: report() });
    const t = text(html);
    // the 9B fits 262,144 here (an estimate from its run on this card); gpt-oss 20B's one run here holds less than its file,
    // so whether any window fits it is not known before its file is read
    expect(html).toContain('<h3 class="oc-title">Run Qwen3.5 9B on this PC</h3>');
    expect(t).toContain('One click sets it up: it downloads Qwen3.5 9B, gets the free program that runs it and starts it on your NVIDIA GeForce RTX 4080 SUPER. Lattice Aspect picked it because, of the models measured, it can keep the most in mind on your NVIDIA GeForce RTX 4080 SUPER: 262,144 tokens with every layer on the card (an estimate).');
    expect(t).toContain(`Make ${HOME}\\Lattice Aspect\\models for the model and ${HOME}\\Lattice Aspect\\engines for the program that runs it.`);
    expect(t).toContain('Speed here about 89 tokens a second at a 32,768 window measured on this card Measured at 32,768, shorter than the 262,144 it will use: none was measured at 262,144.');
    expect(t).toContain('Download 5.3 GiB the model and the program that runs it');
    expect(t).toContain('Free space needs 7.5 GiB on C: 400.0 GiB free');
    expect(t).toContain(`Folder ${HOME}\\Lattice Aspect the model goes in …\\models, the program in …\\engines`);
    expect(t).toContain('Runs on NVIDIA GeForce RTX 4080 SUPER 262,144 tokens of conversation at once');
    // the steps it will take, with their sizes
    expect(html).toContain('aria-label="What Set it up will do"');
    expect(t).toContain('Download Qwen3.5 9B (5.3 GiB) from Hugging Face, and check every file is exactly the one published. 5.3 GiB');
    expect(t).toContain('Save how it runs: 262,144 tokens of conversation it can keep in mind (lowered to the model\'s own limit once its file is read, if that is less), everything on your NVIDIA GeForce RTX 4080 SUPER.');
    expect(t).toContain('Start it on this PC, where only this PC can reach it.');
    expect(html).toMatch(/<button type="button" class="btn primary oc-go">Set it up<\/button>/);
    expect(t).toContain('Choose another model');
    expect(t).toContain('Change the folder');
    expect(t).toContain('Nothing is downloaded, installed or started until you click Set it up, and Cancel stops it at any step. It never sends anything to the model.');
    // the newcomer's words: none of the advanced ones
    expect(t).not.toMatch(/\bengine\b|quantisation|quantization|launch profile|Q4_K_M/i);
  });

  it('how much it can keep in mind: the ladder as a choice, each with what it needs here, the longest that fits chosen, 32,768 called short', () => {
    const html = card({ report: report() });
    const t = text(html);
    expect(html).toContain('<legend class="oc-win-cap">How much it can keep in mind at once</legend>');
    expect(html.match(/<input type="radio" name="oc-window"/g)).toHaveLength(4);
    expect(html).toContain('<input type="radio" name="oc-window" checked="" value="262144"/>');
    expect(t).toContain('262,144 tokens chosen for you needs about 11.0 GiB · fits on your NVIDIA GeForce RTX 4080 SUPER · estimate');
    expect(t).toContain('32,768 tokens needs about 6.0 GiB · fits on your NVIDIA GeForce RTX 4080 SUPER · measured on this card short: fine for a chat, too small for long work');
    expect(t).toContain('262,144 tokens is the largest window estimated to fit your NVIDIA GeForce RTX 4080 SUPER with every layer on it. The model\'s own limit is read once it is downloaded: if it is less than the window chosen, the window is lowered to it.');
    // the owner's own pick: the plan follows it, and the default stays marked
    const mine = text(card({ report: report({ choice: { window: 65536 } }) }));
    expect(mine).toContain('Runs on NVIDIA GeForce RTX 4080 SUPER 65,536 tokens of conversation at once');
    expect(mine).toContain('262,144 tokens chosen for you');
    // gpt-oss 20B: nothing is known to fit before its file is read, so the smallest is set and each says so
    const oss = text(card({ report: report({ choice: { model: 'oss' } }) }));
    expect(oss).toContain('32,768 tokens chosen for you its memory is not known yet · whether it fits is read once the file is here short: fine for a chat, too small for long work');
    expect(oss).toContain('Whether a window fits your NVIDIA GeForce RTX 4080 SUPER is not known until the model\'s file is read, so the smallest, 32,768 tokens, is set.');
  });

  it('a window\'s line says how its need is known, and a window that went over this card when measured says so with its speed', () => {
    const base = { needBytes: 4.9 * GIB, fits: true, known: true, short: false, own: false, headline: '' };
    const card = 'NVIDIA GeForce RTX 4080 SUPER';
    expect(windowLine({ ...base, tokens: 65536, basis: 'between' }, card)).toBe('needs about 4.9 GiB · fits on your NVIDIA GeForce RTX 4080 SUPER · estimate between two measurements');
    expect(windowLine({ ...base, tokens: 131072, basis: 'measured', needBytes: 7.3 * GIB, measured: { profile: 'p', here: false } }, card)).toBe('needs about 7.3 GiB · fits on your NVIDIA GeForce RTX 4080 SUPER · measured on another card');
    expect(windowLine({ ...base, tokens: 262144, basis: 'measured', needBytes: 11.5 * GIB, fits: false, measured: { profile: 'p', here: false }, spilled: { tokens: 262144, profile: 'q', tokPerSec: 53.9 } }, card))
      .toBe('needs about 11.5 GiB · does not fit: measured on your NVIDIA GeForce RTX 4080 SUPER at 262,144 tokens, it went over its memory and ran at about 54 tokens a second · measured on another card');
    expect(windowLine({ ...base, tokens: 32768, basis: 'estimate', needBytes: 8.6 * GIB, tight: true }, card))
      .toBe('needs about 8.6 GiB · tight, may spill on your NVIDIA GeForce RTX 4080 SUPER · estimate');
  });

  it('R1/R2: OneClickCard renders Tight, may spill with its one sentence and disables Set it up when no window fits plainly', () => {
    const rep = report();
    const tightWin = { tokens: 32768, needBytes: 8.6 * GIB, fits: true, known: true, basis: 'estimate' as const, short: true, own: false, tight: true as const, headline: 'Tight, may spill on NVIDIA GeForce RTX 4080 SUPER.' };
    const safeWin = { tokens: 16384, needBytes: 6.6 * GIB, fits: true, known: true, basis: 'estimate' as const, short: true, own: false, headline: 'Likely to fit on NVIDIA GeForce RTX 4080 SUPER.' };
    const withTight = { ...rep, plan: { ...rep.plan, model: { ...rep.plan.model!, window: 16384, windowDefault: 16384, windows: [tightWin, safeWin] } } };
    const html = card({ report: withTight });
    expect(html).toContain('oc-win-tight');
    expect(html).toContain('oc-win-tag-tight">Tight, may spill</span>');
    expect(html).toContain('tight, may spill on your NVIDIA GeForce RTX 4080 SUPER');
    expect(html).toContain('Tight, may spill: the estimate is within its 0.5 GiB error');
    // Tight-only plan with windowNeedsChoice leaves radio unchecked, omits "chosen for you", and disables Set it up
    const tightOnly = { ...rep, plan: { ...rep.plan, blocked: 'No window fits your NVIDIA GeForce RTX 4080 SUPER plainly.', model: { ...rep.plan.model!, window: 32768, windowDefault: 32768, windowNeedsChoice: true as const, windows: [tightWin] } } };
    const htmlOnly = card({ report: tightOnly });
    expect(htmlOnly).not.toContain('checked=""');
    expect(htmlOnly).not.toContain('>chosen for you<');
    expect(htmlOnly).toContain('no window fits plainly');
    expect(htmlOnly).toMatch(/<button type="button" class="btn primary oc-go" disabled="">Set it up<\/button>/);
    // the Recommended tab draws the same card (framed): the tight window and its sentence, never preselected, and the block
    const framedTight = card({ report: withTight, framed: true });
    expect(framedTight).toContain('oc-win-tag-tight">Tight, may spill</span>');
    expect(framedTight).toContain('Tight, may spill: the estimate is within its 0.5 GiB error');
    const framedOnly = card({ report: tightOnly, framed: true });
    expect(framedOnly).not.toContain('checked=""');
    expect(framedOnly).toMatch(/<button type="button" class="btn primary oc-go" disabled="">Set it up<\/button>/);
    // the step-down note (afe85275) is shown under the window choices on Recommended as on the card
    const stepped = { ...rep, plan: { ...rep.plan, model: { ...rep.plan.model!, window: 16384, windowDefault: 16384, windows: [safeWin], windowNote: '16,384 tokens is shorter than the usual list: nothing on it fits your NVIDIA GeForce RTX 4080 SUPER plainly.' } } };
    expect(text(card({ report: stepped, framed: true }))).toContain('16,384 tokens is shorter than the usual list: nothing on it fits your NVIDIA GeForce RTX 4080 SUPER plainly.');
  });

  it('a model already here: the lead keeps its commas; a program found on this PC is named by its file and folder, the whole path its tooltip', () => {
    expect(text(card({ report: report({ library: HAS_9B }) }))).toContain('One click sets it up: it uses Qwen3.5 9B, already here, gets the free program that runs it, and starts it on your NVIDIA GeForce RTX 4080 SUPER.');
    const found = card({ report: report({ library: HAS_9B, detection: FOUND }) });
    expect(text(found)).toContain('One click sets it up: it uses Qwen3.5 9B, already here, and starts it on your NVIDIA GeForce RTX 4080 SUPER.');
    expect(found).toContain(`<li class="oc-skip" title="${WINGET}">`);
    expect(text(found)).toContain('Already on this PC: llama-server.exe in ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe.');
    expect(text(found)).not.toContain('found at C:');
  });

  it('too little space: Set it up cannot be pressed and one sentence says why', () => {
    const html = card({ report: report({ free: 5 * GIB }) });
    expect(html).toMatch(/<button type="button" class="btn primary oc-go" disabled="">Set it up<\/button>/);
    expect(text(html)).toContain('There is not enough free space on C: for this: it needs 7.5 GiB and has 5.0 GiB. Change the folder to one on a drive with more room, or choose a smaller model.');
  });

  it('Choose another model lists every model that fits, each with Set it up and Show me first; Change the folder opens its field', () => {
    const list = card({ report: report(), list: true });
    // since 2026-11-23 (list 3 real use) the card's own list: every model that fits, not the Models tab's five
    expect(list).toContain('aria-label="Models that fit"');
    expect(list).toContain('<span class="faint tiny">Chosen</span>');
    expect(list).toContain('aria-label="Set up gpt-oss 20B (Q4_K_M)"');
    expect(list).toContain('aria-label="Show gpt-oss 20B (Q4_K_M) first"');
    // each with its size and the longest window it keeps on its card
    expect(text(list)).toMatch(/gpt-oss 20B \(Q4_K_M\) 10\.8 GiB to download · .+ · (keeps|fit not known at) [\d,]+ tokens on the NVIDIA GeForce RTX 4080 SUPER/);
    expect(list).not.toContain('>Download</button>');
    expect(list).toContain('Close the list');
    const folder = card({ report: report(), folderOpen: true });
    expect(folder).toContain('aria-label="Change the folder"');
    expect(folder).toContain(`value="${HOME}\\Lattice Aspect"`);
    expect(text(folder)).toContain('Lattice Aspect makes it, with a models folder and an engines folder inside, only when you click Set it up.');
  });

  it('the card it runs on: one small control in a few words when the PC has two cards; chosen, it is said so (list 3 real use)', () => {
    const R9700 = { ...NV16.gpus[0]!, id: 'a', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', deviceId: '7551', dedicatedTotalBytes: { value: 31.86 * GIB, source: 'dxgi-registry' }, dedicatedFreeBytes: { value: 31.5 * GIB, source: 'gpu-counters' } } as GpuFact;
    const two: HardwareProfile = { ...NV16, gpus: [R9700, ...NV16.gpus] };
    const auto = card({ report: report({ hw: two }) });
    expect(auto).toContain('aria-label="The card it runs on"');
    expect(auto).toContain('>on the Radeon AI PRO R9700</button>');
    expect(auto).toContain('>on the RTX 4080 SUPER</button>');
    expect(auto).toMatch(/aria-checked="true"[^>]*>on the Radeon AI PRO R9700</);
    expect(text(auto)).toContain('Chosen for you: the card with the most room for this model.');
    const mine = card({ report: report({ hw: two, choice: { card: 'n' } }) });
    expect(mine).toMatch(/aria-checked="true"[^>]*>on the RTX 4080 SUPER</);
    expect(text(mine)).toContain('You chose this card: the model, its windows and its fit are judged for it alone.');
    expect(text(mine)).toContain('starts it on your NVIDIA GeForce RTX 4080 SUPER');
    // one card: no control
    expect(card({ report: report() })).not.toContain('aria-label="The card it runs on"');
  });

  it('nothing to recommend: the sentence why, and the list offered', () => {
    const html = card({ report: report({ hw: null }) });
    expect(text(html)).toContain('This PC\'s graphics card has not been read yet, so Lattice Aspect cannot recommend a model. You can still choose one from the list.');
    expect(text(html)).toContain('Choose a model from the list');
    expect(html).not.toContain('Set it up</button>');
    expect(text(card({ report: report({ hw: null }), readError: 'nvidia-smi timed out.' }))).toContain('This PC\'s hardware could not be read (nvidia-smi timed out), so Lattice Aspect cannot recommend a model.');
    // while the panel still reads the hardware, it says so
    expect(text(card({ report: report({ hw: null }), reading: true }))).toContain('Reading this PC\'s graphics card and what is already set up…');
  });
});

describe('the card while it runs, and after', () => {
  it('running: each step with its mark and line, the download\'s bytes, and Cancel', () => {
    const html = card({ report: report({ run: run() }) });
    const t = text(html);
    expect(html).toContain('<h3 class="oc-title">Setting up gpt-oss 20B</h3>');
    expect(html).toContain('aria-label="Step 1: Make the folders, done"');
    expect(html).toContain('aria-label="Step 3: Download the model, running"');
    expect(html).toContain('aria-label="Step 4: Save how it runs, later"');
    expect(html).toContain('role="progressbar" aria-label="Progress of gpt-oss-20b-Q4_K_M.gguf" aria-valuemin="0" aria-valuemax="100" aria-valuenow="37"');
    expect(t).toContain('4.0 GiB of 10.8 GiB · 37 % · gpt-oss-20b-Q4_K_M.gguf');
    expect(html).toMatch(/<button type="button" class="btn">Cancel<\/button>/);
    expect(html).not.toContain('Set it up</button>');
  });

  it('a step failed: the sentence that names it, the step\'s own words, and Try again', () => {
    const failed = run({ state: 'failed', detail: '"Download the model" did not finish: The connection was cut. Try again continues from this step.', steps: [...run().steps.slice(0, 2), { id: 'model', state: 'failed', detail: 'The connection was cut.' }, ...run().steps.slice(3)] });
    const html = card({ report: report({ run: failed }) });
    expect(html).toContain('<h3 class="oc-title">Setting up gpt-oss 20B stopped</h3>');
    expect(text(html)).toContain('"Download the model" did not finish: The connection was cut. Try again continues from this step.');
    expect(html).toContain('<span class="ls-says sy-bad">The connection was cut.</span>');
    expect(html).toMatch(/<button type="button" class="btn primary oc-go">Try again<\/button>/);
    expect(card({ report: report({ run: { ...failed, state: 'cancelled', detail: 'Cancelled at "Download the model".' } }) })).toContain('<h3 class="oc-title">Setting up gpt-oss 20B was cancelled</h3>');
    // once the owner picks another model, the old run is not shown and the offer is
    expect(card({ report: report({ run: failed }), hiddenRun: 'r1' })).toContain('Set it up</button>');
  });

  // the profile is named "gpt-oss-20b" (as the setup named it from the file's header before 2026-11-23); its file is the
  // catalog's gpt-oss 20B, so the card says the catalog's name, the one the offer and the run say (one spelling everywhere)
  const ADD = /<button type="button" class="btn primary oc-go lt-add" title="One click makes it an agent of yours and opens its conversation\. Nothing is sent until you write the first message\." aria-label="Add it to my team: gpt-oss 20B"><svg[^>]*>[\s\S]*?<\/svg>Add it to my team<\/button>/;
  it('set up and running: the short status with Add it to my team and Stop; done just now says so', () => {
    const running = report({ profiles: profiles([view('running', { endpointId: 'profile-abc12345' })]), run: run({ state: 'done', step: null, facts: { profileId: 'abc12345' } }) });
    const html = card({ report: running });
    expect(html).toContain('<h3 class="oc-title">gpt-oss 20B is running on this PC</h3>');
    expect(text(html)).toContain('Set up and started. Only this PC can reach it. It keeps 8,192 tokens of conversation in mind at once. Add it to your team to talk to it. One click makes it an agent of yours and opens its conversation. Nothing is sent until you write the first message.');
    expect(html).toMatch(ADD);
    expect(html).toContain('<button type="button" class="btn">Stop</button>');
    expect(html).toContain('>Choose its settings first</button>');
    expect(text(html)).toContain('Set up another model');
    // once an agent is bound to it, the card opens that agent instead, and a quiet link adds another
    const mate = card({ report: running, team: [{ endpoint: 'profile-abc12345', id: 'a'.repeat(32), key: `local:${'a'.repeat(32)}`, title: 'gpt-oss 20B' }] });
    expect(text(mate)).toContain('It is on your team as gpt-oss 20B: talk to it there.');
    expect(mate).toContain('<button type="button" class="btn primary oc-go" title="gpt-oss 20B is on your team: open its conversation">Talk to gpt-oss 20B</button>');
    expect(mate).toContain('>Add another agent on it</button>');
    expect(mate).not.toMatch(ADD);
  });

  it('a run for a model picked from the list ends on the status card with Add it to my team and Stop, not the offer (the bug of 2026-11-22)', () => {
    // the page still holds its pick and its window when the run ends
    const done = run({ state: 'done', step: null, model: { id: 'oss', name: 'gpt-oss 20B' }, facts: { profileId: 'abc12345' }, steps: run().steps.map((s) => ({ id: s.id, state: 'done' as const })) });
    const picked = report({ choice: { model: 'oss', window: 32768 }, ownProfile: 'abc12345', profiles: profiles([view('running', { endpointId: 'profile-abc12345' })]), run: done });
    expect(picked.plan.state).toBe('server');
    const html = card({ report: picked, choice: { model: 'oss', window: 32768 } });
    expect(html).toContain('<h3 class="oc-title">gpt-oss 20B is running on this PC</h3>');
    expect(html).toMatch(ADD);
    expect(html).toContain('>Stop</button>');
    expect(html).not.toContain('Set it up</button>');
    expect(text(html)).not.toContain('Start it on this PC, where only this PC can reach it.');
    // after a reload (no pick at all) it is the same card
    expect(card({ report: report({ ownProfile: 'abc12345', profiles: profiles([view('running', { endpointId: 'profile-abc12345' })]), run: done }) })).toMatch(ADD);
    // Set up another model is the explicit way to an offer, and the offer leads back to the status card
    const another = card({ report: report({ choice: { model: 'q9', another: true }, ownProfile: 'abc12345', profiles: profiles([view('running', { endpointId: 'profile-abc12345' })]), run: done }), choice: { model: 'q9', another: true } });
    expect(another).toContain('Set it up</button>');
    expect(another).toContain('<button type="button" class="ide-link">Back to gpt-oss 20B</button>');
  });

  it('set up, not running: its own Start; starting: a spinner; failed: its log\'s last lines and Try again', () => {
    expect(card({ report: report({ profiles: profiles([view('stopped')]) }) })).toMatch(/gpt-oss 20B is set up, not running[\s\S]*<button type="button" class="btn primary oc-go">Start it<\/button>/);
    // an agent on it is told of: its conversation says its model is not running until it is started
    expect(text(card({ report: report({ profiles: profiles([view('stopped')]) }), team: [{ endpoint: 'profile-abc12345', id: 'b'.repeat(32), key: 'k', title: 'gpt-oss 20B' }] }))).toContain('Start it to use it. gpt-oss 20B, on your team, waits for it: its conversation says its model is not running until it is started.');
    expect(card({ report: report({ profiles: profiles([view('starting')]) }) })).toContain('<h3 class="oc-title">gpt-oss 20B is starting</h3>');
    const failed = card({ report: report({ profiles: profiles([view('failed', { detail: 'gpt-oss-20b ended with exit code 1 before it answered /health on 127.0.0.1:9931.', lines: ['load failed'] })]) }) });
    expect(failed).toContain('<h3 class="oc-title">gpt-oss 20B did not start</h3>');
    expect(failed).toContain('<pre class="tiny oc-lines" aria-label="Last lines of its log">load failed</pre>');
    expect(failed).toMatch(/>Try again<\/button>/);
  });
});

describe('the tabs (2026-11-24, in place of the split pane and the Advanced door)', () => {
  const parts = { recommended: createElement('p', null, 'CARD'), find: createElement('p', null, 'SEARCH'), here: createElement('p', null, 'LIBRARY'), others: createElement('p', null, 'MACHINES'), strip: createElement('p', null, 'STRIP') };
  const draw = (place: LocalPlace) => renderToStaticMarkup(createElement(LocalModelsView, { ...parts, place }));
  it('one tab control at the top; each tab alone at the full width under it, nothing beside it', () => {
    const rec = draw('recommended');
    expect(rec).toContain('<section class="lm lm-places" aria-label="Local models">');
    const top = rec.slice(rec.indexOf('lm-place-tabs'), rec.indexOf('</header>'));
    expect(top.match(/role="tab"/g)).toHaveLength(5); // Other computers is the fifth (2026-12-22)
    expect(rec).toContain('<div class="lm-place lm-place-rec"><p>CARD</p></div>');
    expect(rec).not.toContain('LIBRARY');
    // Advanced stays in place, hidden, with its strip and inner tabs (an unsaved form there survives a tab switch)
    expect(rec).toMatch(/<div class="lm-adv" hidden=""><header class="lm-head"><p>STRIP<\/p>/);
    // Find a model stays in place, hidden, so its search is as it was on the way back
    expect(rec).toContain('<div class="lm-place lm-place-find" hidden=""><p>SEARCH</p></div>');
    expect(draw('find')).toContain('<div class="lm-place lm-place-find"><p>SEARCH</p></div>');
    expect(draw('here')).toContain('<div class="lm-place lm-place-here"><p>LIBRARY</p></div>');
    // Advanced: the strip and the inner tabs, as the panel was before
    const adv = draw('advanced');
    expect(adv).toContain('<div class="lm-adv"><header class="lm-head"><p>STRIP</p>');
    expect(adv).toContain('aria-label="Local models tabs"');
    // the card stays in place, hidden (its picks are kept while another tab is shown, L2)
    expect(adv).toContain('<div class="lm-place lm-place-rec" hidden=""><p>CARD</p></div>');
    // without the card, the panel is drawn as it always was
    expect(renderToStaticMarkup(createElement(LocalModelsView, {}))).toContain('<section class="lm" aria-label="Local models"><header class="lm-head">');
  });
  it('Recommended opens with its state, what it is and why, from the plan as read: not downloaded, downloaded, running', () => {
    const fresh = recommendedStatus(report(), false)!;
    expect(fresh).toMatchObject({ mark: 'none', state: 'Not downloaded yet', what: 'Lattice Aspect\'s pick for this PC: Qwen3.5 9B' });
    expect(fresh.why).toMatch(/can keep the most in mind/);
    expect(recommendedStatus(report({ library: HAS_9B }), false)).toMatchObject({ mark: 'here', state: 'Downloaded, not set up' });
    expect(recommendedStatus(report({ profiles: profiles([view('running')]) }), false)).toMatchObject({ mark: 'running', state: 'Running', what: 'Set up on this PC: gpt-oss 20B' });
    expect(recommendedStatus(report({ profiles: profiles([view('stopped')]) }), false)).toMatchObject({ state: 'Set up, not running' });
    expect(recommendedStatus(report(), true)).toMatchObject({ state: 'Not downloaded yet' });
    expect(recommendedStatus(report({ run: run() }), true)).toMatchObject({ mark: 'busy', state: 'Setting up' });
    expect(recommendedStatus(undefined, false)).toBeNull();
    // drawn only when framed (the Recommended tab), with the quiet way to look elsewhere
    const framed = card({ report: report(), framed: true, onFind: () => undefined });
    expect(framed).toContain('Find a different model');
    // one statement at the top (2026-11-25): the model is named once, by the opening line; no second title, and the why
    // is said once; "one click sets it up" and everything below it stay
    expect(framed).not.toContain('oc-title');
    expect(text(framed).match(/Qwen3\.5 9B on this PC|Run Qwen3\.5 9B/g)).toBeNull();
    expect(text(framed).match(/can keep the most in mind/g)).toHaveLength(1);
    expect(framed.indexOf('oc-status')).toBeLessThan(framed.indexOf('One click sets it up'));
    expect(framed).toMatch(/>Set it up<\/button>/);
    // running, framed: named once too
    const up = card({ report: report({ profiles: profiles([view('running')]) }), framed: true });
    expect(up).not.toContain('is running on this PC</h3>');
    expect(text(up)).toContain('Set up on this PC: gpt-oss 20B');
    expect(card({ report: report() })).not.toContain('oc-status');
  });
  it('M2: a set-up server\'s state reads the same on Recommended and On this PC, from the same input; the why fits the state', () => {
    for (const state of ['running', 'linked', 'starting', 'failed', 'stopped'] as const) {
      const p = profiles([view(state)]);
      const status = recommendedStatus(report({ profiles: p }), false)!;
      const row = hereRows({ library: LIBRARY, profiles: p })[0]!;
      expect([state, status.state]).toEqual([state, row.says]);
      // never "the model this PC runs now" of a server that is not running
      if (state !== 'running' && state !== 'linked') expect(`${state}: ${status.why}`).not.toMatch(/the model this PC runs now|; it is running now/);
    }
    const why = (state: ProfileView['state'], ownProfile?: string) => recommendedStatus(report({ profiles: profiles([view(state)]), ...(ownProfile ? { ownProfile } : {}) }), false)!.why;
    // "Lattice Aspect set it up here" only of the one-press setup's own profile
    expect(why('running')).toBe('It is set up on this PC to keep 8,192 tokens in mind; it is running now.');
    expect(why('running', 'abc12345')).toBe('Lattice Aspect set it up here to keep 8,192 tokens in mind; it is running now.');
    expect(why('stopped')).toBe('It is set up on this PC to keep 8,192 tokens in mind; it is not running now: Start runs it.');
    expect(why('failed', 'abc12345')).toMatch(/its last start did not finish/);
    expect(why('linked', 'abc12345')).toMatch(/^Something other than Lattice Aspect started it/);
    // a downloaded file with no profile reads as On this PC reads it
    expect(recommendedStatus(report({ library: HAS_9B }), false)!.state).toBe('Downloaded, not set up');
    // E1: a stopped hand-made profile whose command cannot be built is set up on both screens, and neither offers Start
    const broken = profiles([view('stopped', { command: undefined, commandProblem: 'The program C:\\E\\llama-server.exe does not exist.' })]);
    const st = recommendedStatus(report({ profiles: broken }), false)!;
    const brokenRow = hereRows({ library: LIBRARY, profiles: broken })[0]!;
    expect([st.state, brokenRow.says]).toEqual(['Set up, not running', 'Set up, not running']);
    expect(st.why).toMatch(/Start is not available: The program C:\\E\\llama-server\.exe does not exist\.$/);
    expect(brokenRow.start).toEqual({ ok: false, why: 'Its command cannot be built: The program C:\\E\\llama-server.exe does not exist.' });
    const brokenCard = card({ report: report({ profiles: broken }), framed: true });
    expect(brokenCard).not.toMatch(/>Start it</);
    expect(text(brokenCard)).toContain('Start is not available: The program C:\\E\\llama-server.exe does not exist. Its settings are under Advanced › Servers.');
  });
  it('placeOf: the walk lands on Recommended; the pick wins; else the default decided once, or "reading" until it can be', () => {
    expect(placeOf(undefined, undefined, undefined)).toBe('reading');
    expect(placeOf(undefined, undefined, 'recommended')).toBe('recommended');
    expect(placeOf(undefined, undefined, 'here')).toBe('here');
    expect(placeOf(undefined, 'setup', 'here')).toBe('recommended');
    expect(placeOf(undefined, 'setup', undefined)).toBe('recommended');
    expect(placeOf('find', 'setup', 'recommended')).toBe('recommended');
    expect(placeOf('advanced', 'setup', 'recommended')).toBe('advanced');
    expect(placeOf('find', undefined, 'here')).toBe('find');
    // an inner tab kept with the workspace never chooses the top tab by itself
    expect(placeOf(undefined, 'engines', 'recommended')).toBe('recommended');
    expect(placeOf(undefined, 'engines', 'here')).toBe('here');
  });

  it('slice 4: running model status card offers one-click Evidence button and renders shared EvidenceSheets', () => {
    const running = report({ profiles: profiles([view('running', { endpointId: 'profile-abc12345' })]) });
    const html = card({
      report: running,
      serverEvidence: {
        query: { file: 'gpt-oss-20b-Q4_K_M.gguf' },
        verifiedHere: true,
        savedCopy: null,
        sources: [{ kind: 'measured', title: 'Verified on this PC', card: 'NVIDIA GeForce RTX 4080 SUPER', date: '2026-11-25', source: 'Lattice Aspect on this PC', lines: ['Started by Lattice Aspect on this PC and confirmed healthy (/health and /props); speed not measured.', 'Served window: 8,192 tokens.'] }],
      },
    });
    const t = text(html);
    expect(t).toContain('Evidence');
    expect(t).toContain('Verified on this PC');
    expect(t).toContain('Served window: 8,192 tokens.');
    expect(html).toContain('class="ev-badge"');
    expect(html).toContain('class="lc-spec ma-sheet"');
  });
});
