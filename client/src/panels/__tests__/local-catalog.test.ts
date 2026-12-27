import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { judgeCatalog, linkCatalog, validateCatalogFile, type CatalogEngine, type CatalogModel, type CatalogProfile, type CatalogReport, type Judged, type MeasuredRun, type Placed } from '@shared/local-catalog';
import type { LocalServerState } from '@shared/local-runtimes';
import type { LibraryModel } from '@shared/local-models';
import type { ProfilesReport } from '@shared/local-profiles';
import { CatalogDownload, CatalogFilesView, CatalogModelsView, CatalogProfilesView, ESTIMATE_LINE, MeasuredView, RunsView, SuggestionsView, engineWhat, launchPrefill, modelWhat, settingsText, windowChip } from '../LocalCatalog';
import { catalogSuggestions, windowLadder } from '@shared/local-setup';
import { fitCards, type GpuFact, type HardwareProfile } from '@shared/local-hardware';
import { ProfileForm, ProfilesView } from '../LaunchProfiles';

const BACKENDS: ProfilesReport['backends'] = [{ kind: 'llama-cpp', label: 'llama.cpp server', startable: true, health: '/health', defaultPort: 9931 }, { kind: 'vllm', label: 'vLLM', startable: false, health: '/health', defaultPort: 8000 }];

/**
 * The catalog's lists (cockpit plan C1, 2026-11-21): models on the Models tab and profiles on the Servers tab since the four
 * tabs (cockpit plan C4, 2026-11-22). The engine rows, the problems and the folder for the user's own files moved with
 * their content to the Engines tab (local-engines.test.ts).
 */

const GIB = 1024 ** 3;
const VULKAN: Judged<CatalogEngine> = { id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', licence: 'MIT', notes: ['Runs AMD, NVIDIA and Intel cards.'],
  native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'github-release', repo: 'ggml-org/llama.cpp', asset: 'llama-{tag}-bin-win-vulkan-x64.zip' } }, origin: 'shipped', from: 'shipped', verdict: { applies: true, why: 'Needs no particular hardware.' } };
const WINGET: Judged<CatalogEngine> = { ...VULKAN, id: 'llama-cpp-winget', name: 'llama.cpp server (winget)', native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'winget', packageId: 'ggml.llamacpp' } } };
const MODEL: Placed<CatalogModel> = { id: 'qwen-small', name: 'Qwen small', kind: 'text', source: { kind: 'huggingface', repo: 'someone/qwen-small-GGUF', revision: 'abcdef0123456789abcdef0123456789abcdef01' }, files: [{ path: 'a.gguf', role: 'model', bytes: 4 * GIB }, { path: 'mmproj.gguf', role: 'projector', bytes: GIB }], quantization: 'Q4_K_M', contextTokens: 131072, origin: 'user', from: 'mine.json' };
const PROFILE: Judged<CatalogProfile> = { id: 'qwen-small-vulkan', name: 'Qwen small on Vulkan', engine: 'llama-cpp-vulkan', model: 'qwen-small', settings: { contextTokens: 32768, gpuLayers: 99, kvCacheType: 'q8_0', speculative: { method: 'mtp', draftTokens: 3 } },
  measured: { on: 'one Radeon AI PRO R9700', at: '2026-11-21T10:00:00Z', by: 'a tester', build: 'b7000', servedWindow: 32768, speeds: [{ promptTokens: 512, prefillTokPerSec: 1234.56, decodeTokPerSec: 31.25 }] }, origin: 'user', from: 'mine.json', verdict: { applies: true, why: 'Needs no particular hardware.' } };
const MINE: Judged<CatalogProfile> = { ...PROFILE, id: 'quick', name: 'Quick try', settings: {}, measured: undefined };

const report = (over: Partial<CatalogReport> = {}, catalog: Partial<CatalogReport['catalog']> = {}): CatalogReport => ({ catalog: { engines: [VULKAN], models: [], profiles: [], ...catalog }, problems: [], folder: 'D:\\Data\\local-catalog', files: [], hardwareAt: null, ...over });
const models = (r: CatalogReport) => renderToStaticMarkup(createElement(CatalogModelsView, { report: r }));
const profiles = (r: CatalogReport) => renderToStaticMarkup(createElement(CatalogProfilesView, { report: r }));
const row = (html: string, label: string) => { const at = html.indexOf(`aria-label="${label}"`); return html.slice(at, html.indexOf('</li>', at)); };

describe('Catalog: what an engine is (the Engines tab uses the same words)', () => {
  it('says the route, the source and the repository or package', () => {
    expect(engineWhat(VULKAN)).toBe('Native Vulkan build from GitHub releases (ggml-org/llama.cpp)');
    expect(engineWhat(WINGET)).toBe('Native Vulkan build from winget (ggml.llamacpp)');
    expect(engineWhat({ ...VULKAN, native: { route: 'own', binary: 'ollama.exe', source: { kind: 'installer-page', url: 'https://ollama.com/download/windows' } } })).toBe('Native build from its installer page');
    expect(engineWhat({ container: { image: 'docker.io/someone/box@sha256:abc', gpu: 'amd-wsl-bridge', command: ['llama-server'] } })).toBe('Container, AMD bridge');
  });
});

describe('Catalog: the rows', () => {
  it('draws a model on the Models tab and a profile with its measured block on the Servers tab; a user\'s own unmeasured profile says so', () => {
    const r = report({ hardwareAt: new Date(Date.now() - 60_000).toISOString() }, { models: [MODEL], profiles: [PROFILE, MINE] });
    const m = models(r);
    expect(m).toContain('<h4>From the catalog</h4>');
    expect(row(m, 'Model Qwen small')).toContain('Text model from Hugging Face (someone/qwen-small-GGUF at abcdef0) · 2 files, 5.0 GiB · Q4_K_M · up to 131,072 tokens');
    expect(row(m, 'Model Qwen small')).toContain('yours (mine.json)');
    const html = profiles(r);
    expect(html).toContain('<h4>Catalog profiles</h4>');
    const p = row(html, 'Profile Qwen small on Vulkan');
    expect(p).toContain('llama.cpp server (Vulkan) with Qwen small');
    expect(p).toContain('32,768 token window · 99 layers on the card · KV cache q8_0 · speculative decoding: MTP, 3 tokens');
    // the measured block reads as a spec sheet (cockpit plan C6): the facts, then the speeds as a small table
    expect(p).toContain('<p class="lc-run-head"><span class="lc-run-kind">Measured</span><span class="lc-run-from">one Radeon AI PRO R9700</span></p>');
    expect(p).toContain('<dt>When</dt><dd>2026-11-21</dd>');
    expect(p).toContain('<dt>By</dt><dd>a tester</dd>');
    expect(p).toContain('<dt>Build</dt><dd>b7000</dd>');
    expect(p).toContain('<dt>Window</dt><dd>32,768 tokens served</dd>');
    expect(p).not.toContain('<dt>Report</dt>');
    expect(p).toContain('<tr><td>512</td><td>1,234.6</td><td>31.3</td></tr>');
    expect(row(html, 'Profile Quick try')).toContain('Not measured.');
    expect(html).toMatch(/Matched against the hardware read [^<]+\./);
    expect(profiles(report())).toContain('The hardware has not been read yet, so no entry is matched against it.');
    expect(html).not.toMatch(/<button/);
    expect(modelWhat({ ...MODEL, kind: 'image', files: [MODEL.files[0]!], quantization: undefined, contextTokens: undefined, gated: true })).toBe('Image model from Hugging Face (someone/qwen-small-GGUF at abcdef0) · 1 file, 4.0 GiB · gated');
    expect(settingsText(MINE)).toBe('');
  });
});

describe('Catalog: empty lists and a failed read', () => {
  it('says what would fill each empty list, in one line', () => {
    expect(models(report())).toContain('None yet. Models arrive with the measured profiles.');
    expect(profiles(report())).toContain('None yet. A profile ships only once it was measured on Windows.');
  });

  it('cockpit plan C3: a model whose files all carry a SHA-256 has Download; one that does not says why it cannot be fetched', () => {
    const FETCHABLE: Placed<CatalogModel> = { ...MODEL, id: 'qwen-ok', name: 'Qwen ok', files: [{ path: 'a.gguf', role: 'model', bytes: 4 * GIB, sha256: 'a'.repeat(64) }, { path: 'mmproj.gguf', role: 'projector', bytes: GIB }] };
    const html = models(report({}, { models: [MODEL, FETCHABLE] }));
    expect(row(html, 'Model Qwen ok')).toContain('<button type="button" class="btn sm ghost">Download</button>');
    expect(row(html, 'Model Qwen small')).not.toContain('<button');
    expect(row(html, 'Model Qwen small')).toContain('Not fetchable: Qwen small cannot be fetched: a.gguf has no SHA-256 in the catalog, and a set is always verified.');
    // the form it opens: the library folder, the optional projector, the set's size, Download set and Close
    const withProjector: CatalogModel = { ...FETCHABLE, files: [FETCHABLE.files[0]!, { path: 'mmproj.gguf', role: 'projector', bytes: GIB, sha256: 'b'.repeat(64) }] };
    const form = renderToStaticMarkup(createElement(CatalogDownload, { m: withProjector, folders: ['D:\\Models'], onClose: () => undefined }));
    expect(form).toContain('<option value="D:\\Models" selected="">D:\\Models</option>');
    expect(form).toContain('Vision projector');
    expect(form).toContain('1 file, 4.0 GiB, each checked against the SHA-256 the catalog gives, into its own folder (someone--qwen-small-GGUF).');
    expect(form).toMatch(/<button type="button" class="btn sm primary">Download set<\/button>/);
    expect(form).toContain('>Close</button>');
    const none = renderToStaticMarkup(createElement(CatalogDownload, { m: withProjector, folders: [], onClose: () => undefined }));
    expect(none).toContain('The model library has no folder yet: add one in Models first.');
    expect(none).toMatch(/<button type="button" class="btn sm primary" disabled="">Download set<\/button>/);
  });

  it('a read that failed, and one still under way, on either tab', () => {
    expect(renderToStaticMarkup(createElement(CatalogModelsView, { error: 'boom' }))).toMatch(/The catalog could not be read: boom/);
    expect(renderToStaticMarkup(createElement(CatalogProfilesView, { error: 'boom' }))).toMatch(/The catalog could not be read: boom/);
    expect(renderToStaticMarkup(createElement(CatalogModelsView, {}))).toMatch(/Reading the catalog/);
    expect(renderToStaticMarkup(createElement(CatalogProfilesView, {}))).toMatch(/Reading the catalog/);
  });
});

// ---------------------------------------------------------------------------------------------- the owner's own builds (C6)

const HW = { vendor: 'amd', deviceIds: ['7551'], minVramGiB: 30 } as const;
const STRATA: Judged<CatalogEngine> = { id: 'strata-r9700', name: 'Strata (HIP engine) on the R9700', kind: 'strata', homepage: 'https://github.com/someone/strata', licence: 'MIT', hardware: { ...HW, deviceIds: [...HW.deviceIds] }, linked: { endpoint: 'strata-flash-next' }, origin: 'user', from: 'r9700.json', verdict: { applies: true, why: 'Needs an AMD card (device 7551) with at least 30 GiB; this PC has one with 31.7 GiB.' } };
const FLASH: Placed<CatalogModel> = { id: 'flash', name: 'Flash Next IQ3_XXS', kind: 'text', source: { kind: 'local', from: 'Strata\'s own download' }, quantization: 'IQ3_XXS', contextTokens: 262144, files: [{ path: 'flash-00001-of-00002.gguf', role: 'shard', bytes: 40 * GIB }, { path: 'flash-00002-of-00002.gguf', role: 'shard', bytes: 20 * GIB }, { path: 'mmproj-flash.gguf', role: 'projector', bytes: GIB }], origin: 'user', from: 'r9700.json' };
const INSIDE: Placed<CatalogModel> = { id: 'inside', name: 'Kept in WSL', kind: 'text', source: { kind: 'local' }, files: [], origin: 'user', from: 'r9700.json' };
const LINKED: Judged<CatalogProfile> = { id: 'strata-262k', name: 'Flash Next on Strata · 262,144 window', engine: 'strata-r9700', model: 'flash', settings: { contextTokens: 262144, kvCacheType: 'q8_0', concurrentRequests: 1, speculative: { method: 'mtp' } }, notes: ['The KV cache is INT8 KV as Strata names it.'],
  measured: { on: 'AMD Radeon AI PRO R9700 (32 GB), Windows 11', at: '2026-10-27', by: 'Strata\'s installation validation', source: 'installation-validation.md, 2026-10-27', build: 'Strata 0.2.7', servedWindow: 262144, speeds: [{ promptTokens: 57, decodeTokPerSec: 92.3 }, { promptTokens: 119988, prefillTokPerSec: 1472.1 }], notes: ['MTP draft acceptance 65%.'] },
  origin: 'user', from: 'r9700.json', verdict: STRATA.verdict };
const Q27: Placed<CatalogModel> = { id: 'q27', name: 'Qwen 27B Q6_K MTP', kind: 'text', source: { kind: 'local' }, files: [{ path: 'Q27-MTP.gguf', role: 'model', bytes: 21 * GIB }, { path: 'Q27.gguf', role: 'model', bytes: 20 * GIB }, { path: 'mmproj-Q27.gguf', role: 'projector', bytes: GIB }], origin: 'user', from: 'r9700.json' };
const NATIVE: Judged<CatalogProfile> = { id: 'q27-mtp', name: 'Qwen 27B on llama.cpp with MTP · 32,768 window', engine: 'llama-cpp-winget', model: 'q27', settings: { contextTokens: 32768, gpuLayers: 999, concurrentRequests: 1, speculative: { method: 'mtp' }, projector: false }, origin: 'user', from: 'r9700.json', verdict: { applies: true, why: 'Needs no particular hardware.' } };
const server = (over: Partial<LocalServerState>): LocalServerState => ({ id: 'strata-flash-next', label: 'Strata · Flash Next', host: '127.0.0.1:8081', state: 'not-running', canStart: true, canStop: true, timeoutSec: 300, contextTokens: 262144, ...over });
const linkedRow = (servers?: LocalServerState[], more: object = {}) => row(renderToStaticMarkup(createElement(CatalogProfilesView, { report: report({}, { engines: [VULKAN, STRATA], models: [FLASH], profiles: [LINKED] }), servers, onUse: () => undefined, ...more })), `Profile ${LINKED.name}`);
const lib = (fileName: string, bytes: number, role: LibraryModel['role'] = 'model', folder = 'D:\\Models'): LibraryModel => ({ id: fileName, folder, path: `${folder}\\${fileName}`, relative: fileName, fileName, format: 'gguf', role, bytes, parts: { found: 1, expected: null }, modifiedAt: '2026-11-21T10:00:00Z', header: null, usedBy: [] });

describe('C6: a linked profile is shown as the owner\'s own server', () => {
  it('with its endpoint not running: the name, yours (file), the model, the settings, the server with Start, then the measured block', () => {
    const r = linkedRow([server({})]);
    expect(r).toContain('<b>Flash Next on Strata · 262,144 window</b>');
    expect(r).toContain('yours (r9700.json)');
    expect(r).toContain('Strata (HIP engine) on the R9700 with Flash Next IQ3_XXS');
    expect(r).toContain('262,144 token window · KV cache q8_0 · 1 request at once · speculative decoding: MTP');
    expect(r).toContain('aria-label="Server Strata · Flash Next"');
    expect(r).toMatch(/<span class="lc-server-state faint" role="status">not running · set up for 262,144 tokens<\/span>/);
    expect(r).toMatch(/<button type="button" class="btn sm">.*Start<\/button>/);
    expect(r).not.toContain('Stop</button>');
    expect(r.indexOf('lc-server')).toBeLessThan(r.indexOf('lc-spec'));
    // never offered to install, download or turn into a launch profile
    expect(r).not.toMatch(/Use as a launch profile|Download|Install/);
  });

  it('starting, running and failed: the state in words and the endpoint\'s own controls', () => {
    const starting = linkedRow([server({ state: 'starting', elapsedSec: 12 })]);
    expect(starting).toContain('starting · 12 s (up to 300 s)');
    expect(starting).toContain('ag-spinner');
    expect(starting).not.toMatch(/Start<\/button>|Stop<\/button>/);
    const running = linkedRow([server({ state: 'running', model: 'qwen3.8-flash-next-iq3_xxs', context: 262144 })]);
    expect(running).toMatch(/<span class="lc-server-state sy-ok" role="status">running · qwen3\.8-flash-next-iq3_xxs · serving 262,144 tokens<\/span>/);
    expect(running).toMatch(/<button type="button" class="btn sm ghost">.*Stop<\/button>/);
    expect(running).not.toContain('Start</button>');
    const short = linkedRow([server({ state: 'running', context: 201520, contextShort: true })]);
    expect(short).toContain('Strata · Flash Next is serving a 201,520 tokens window, less than the 262,144 tokens it is set up for.');
    const failed = linkedRow([server({ state: 'failed', detail: 'it did not answer within 300 s.', lines: ['loading experts', 'exit 1'] })]);
    expect(failed).toContain('did not start: it did not answer within 300 s.');
    expect(failed).toMatch(/Try again<\/button>/);
    expect(failed).toContain('<details class="lc-server-lines" open="">');
    expect(failed).toContain('loading experts\nexit 1');
    const noStop = linkedRow([server({ state: 'running', canStop: false })]);
    expect(noStop).not.toContain('Stop</button>');
    const manual = linkedRow([server({ canStart: false })]);
    expect(manual).not.toContain('Start</button>');
    expect(manual).toContain('Your settings give it no launcher: start it yourself.');
  });

  it('with no endpoint of that id: the same row without controls, and one faint line', () => {
    const r = linkedRow([server({ id: 'something-else' })]);
    expect(r).toContain('<p class="faint tiny">This entry is for a server named strata-flash-next in your settings. None with that name is set up on this PC.</p>');
    expect(r).not.toContain('<button');
    expect(r).toContain('lc-spec');
    expect(linkedRow([])).toContain('None with that name is set up on this PC.');
    expect(linkedRow(undefined)).toContain('Reading the servers set up on this PC…');
    expect(linkedRow(undefined, { serversError: 'boom' })).toContain('The servers set up on this PC could not be read: boom');
  });
});

describe('C6: the measured block as recorded', () => {
  it('a row with only the figure it has, the report it comes from, and its notes', () => {
    const html = renderToStaticMarkup(createElement(MeasuredView, { run: LINKED.measured as MeasuredRun }));
    expect(html).toContain('<span class="lc-run-kind">Measured</span><span class="lc-run-from">AMD Radeon AI PRO R9700 (32 GB), Windows 11</span>');
    expect(html).toContain('<dt>When</dt><dd>2026-10-27</dd>');
    expect(html).toContain('<dt>By</dt><dd>Strata&#x27;s installation validation</dd>');
    expect(html).toContain('<dt>Report</dt><dd>installation-validation.md, 2026-10-27</dd>');
    expect(html).toContain('<dt>Window</dt><dd>262,144 tokens served</dd>');
    expect(html).toContain('<th scope="col">Prompt tokens</th><th scope="col">Prefill, tokens/s</th><th scope="col">Decode, tokens/s</th>');
    expect(html).toContain('<tr><td>57</td><td><span class="faint" title="Not in the report">—</span></td><td>92.3</td></tr>');
    expect(html).toContain('<tr><td>119,988</td><td>1,472.1</td><td><span class="faint" title="Not in the report">—</span></td></tr>');
    expect(html).toContain('<li>MTP draft acceptance 65%.</li>');
    const g2 = renderToStaticMarkup(createElement(MeasuredView, { run: { on: 'x', at: '2026-11-21', by: 'y', build: 'z', loadSeconds: 18.1, vramGiB: 23.8 } }));
    expect(g2).toContain('<dt>Load</dt><dd>18.1 s</dd>');
    expect(g2).toContain('<dt>Video memory</dt><dd>23.8 GiB</dd>');
    expect(g2).toContain('No speeds recorded.');
  });
});

describe('C6: models already on this PC', () => {
  it('say so, offer no download, and list their files; one kept elsewhere says that', () => {
    const html = models(report({}, { models: [FLASH, INSIDE] }));
    const f = row(html, 'Model Flash Next IQ3_XXS');
    expect(f).toContain('Text model already on this PC · 3 files, 61.0 GiB · IQ3_XXS · up to 262,144 tokens');
    expect(f).toContain('Weights: Strata&#x27;s own download');
    expect(f).toContain('This model&#x27;s files are already on this PC; nothing is fetched.');
    expect(f).not.toContain('<button');
    expect(f).not.toContain('Not fetchable');
    expect(row(html, 'Model Kept in WSL')).toContain('Text model already on this PC · its files kept where Lattice Aspect does not look');
    expect(engineWhat(STRATA)).toBe('Your own server, started through your settings (strata-flash-next)');
  });
});

describe('C6: Use as a launch profile', () => {
  it('fills the form from the entry, with the model file found in the library by name and size', () => {
    const p = launchPrefill(NATIVE, Q27, [lib('Q27-MTP.gguf', 21 * GIB), lib('Q27.gguf', 20 * GIB), lib('mmproj-Q27.gguf', GIB, 'projector')]);
    expect(p).toEqual({ from: NATIVE.name, input: { name: NATIVE.name, backend: 'llama-cpp', contextTokens: 32768, gpuLayers: 999, concurrentRequests: 1, speculative: { method: 'draft-mtp' }, model: 'D:\\Models\\Q27-MTP.gguf' }, lines: [] });
    // the projector only when the profile uses one
    expect(launchPrefill({ ...NATIVE, settings: { ...NATIVE.settings, projector: true } }, Q27, [lib('Q27-MTP.gguf', 21 * GIB), lib('mmproj-Q27.gguf', GIB, 'projector')]).input.projector).toBe('D:\\Models\\mmproj-Q27.gguf');
    // a split model: its first shard, with the size of every shard
    expect(launchPrefill({ ...NATIVE, model: 'flash' }, FLASH, [lib('flash-00001-of-00002.gguf', 60 * GIB)]).input.model).toBe('D:\\Models\\flash-00001-of-00002.gguf');
    const html = renderToStaticMarkup(createElement(ProfileForm, { backends: BACKENDS, prefill: { key: 1, ...p }, onSave: async () => undefined, onCancel: () => undefined }));
    expect(html).toContain('aria-label="Add a profile"');
    expect(html).toContain(`Filled from the catalog&#x27;s ${NATIVE.name}. Nothing is saved until you click Save, and nothing runs until you click Start.`);
    expect(html).toContain(`value="${NATIVE.name}"`);
    expect(html).toContain('value="D:\\Models\\Q27-MTP.gguf"');
    expect(html).toContain('value="32768"');
    expect(html).toContain('value="999"');
    expect(html).toMatch(/<option value="draft-mtp" selected="">/);
    expect(html).toContain('value="9931"');
  });

  it('the window starts at the largest that fits the card with every layer on it; the windows are offered beside the field, the profile\'s own among them', () => {
    // 64 layers × 1 KV head × (256 + 256) × 2 bytes: 64 KiB a token, so 131,072 tokens is 8 GiB beside 21 GiB of weights on 31.5 GiB free
    const file = { ...lib('Q27-MTP.gguf', 21 * GIB), header: { state: 'read' as const, readBytes: 1, facts: { version: 3, architecture: 'qwen3', name: null, sizeLabel: null, parameters: null, quantization: 'Q6_K', quantSource: 'header' as const, contextLength: 262144, layers: 64, kvHeads: 1, keyLength: 256, valueLength: 256, tensorCount: 1, headerBytes: 1, splitCount: null, kind: null, notes: [] } } };
    const p = launchPrefill(NATIVE, Q27, [file], { hardware: AMD32, catalog: report({}, { models: [Q27], profiles: [NATIVE] }) });
    expect(p.input.contextTokens).toBe(131072);
    expect(p.windows!.note).toBe('The window starts at 131,072: 131,072 tokens is the largest window estimated to fit your AMD Radeon AI PRO R9700 with every layer on it. This profile names 32,768 tokens; press it below to use that instead.');
    expect(p.windows!.options.map((o) => o.label)).toEqual(['262,144 · unlikely to fit · estimate', '131,072 · fits · estimate', '65,536 · fits · estimate', '32,768 · fits · estimate', '16,384 · fits · estimate', '8,192 · fits · estimate', '4,096 · fits · estimate']);
    const html = renderToStaticMarkup(createElement(ProfileForm, { backends: BACKENDS, prefill: { key: 4, ...p }, onSave: async () => undefined, onCancel: () => undefined }));
    expect(html).toContain('value="131072"');
    expect(html).toContain('<button type="button" class="btn sm" aria-pressed="true">131,072 · fits · estimate</button>');
    expect(html).toContain('<button type="button" class="btn sm ghost" aria-pressed="false">32,768 · fits · estimate</button>');
    // without a hardware reading the profile's own window stands, as before
    expect(launchPrefill(NATIVE, Q27, [file]).input.contextTokens).toBe(32768);
  });

  it('a file that is not in the library, or is there twice, stays empty with one line saying which to add', () => {
    const missing = launchPrefill(NATIVE, Q27, [lib('Q27-MTP.gguf', 5 * GIB)]);
    expect(missing.input).not.toHaveProperty('model');
    expect(missing.lines).toEqual(['Add Q27-MTP.gguf (21.0 GiB) to the model library in Models, then choose it as the model file.']);
    expect(launchPrefill(NATIVE, Q27, [lib('Q27-MTP.gguf', 21 * GIB), lib('Q27-MTP.gguf', 21 * GIB, 'model', 'E:\\Other')]).lines).toEqual(['Q27-MTP.gguf is in the model library 2 times; choose which as the model file.']);
    expect(launchPrefill(NATIVE, Q27, undefined).lines).toEqual(['The model library could not be read, so the model file (Q27-MTP.gguf) is left empty.']);
    expect(launchPrefill({ ...NATIVE, model: 'inside' }, INSIDE, []).lines).toEqual(['Kept in WSL names no model file, so choose the model file yourself.']);
    const html = renderToStaticMarkup(createElement(ProfileForm, { backends: BACKENDS, prefill: { key: 2, ...missing }, onSave: async () => undefined, onCancel: () => undefined }));
    expect(html).toContain('<p class="sy-warn tiny">Add Q27-MTP.gguf (21.0 GiB) to the model library in Models, then choose it as the model file.</p>');
    expect(html).toContain('<input class="input" list="lp-models" placeholder="Full path of a .gguf file" value=""/>');
  });

  it('is offered on a llama.cpp profile only, never on a linked one, and the form opens on the Servers tab with it', () => {
    const html = renderToStaticMarkup(createElement(CatalogProfilesView, { report: report({}, { engines: [VULKAN, WINGET, STRATA], models: [Q27, FLASH], profiles: [NATIVE, LINKED] }), servers: [], onUse: () => undefined }));
    expect(row(html, `Profile ${NATIVE.name}`)).toContain('>Use as a launch profile</button>');
    expect(row(html, `Profile ${LINKED.name}`)).not.toContain('Use as a launch profile');
    const view = renderToStaticMarkup(createElement(ProfilesView, { report: { backends: BACKENDS, profiles: [] }, prefill: { key: 3, ...launchPrefill(NATIVE, Q27, []) } }));
    expect(view).toContain('aria-label="Filled from the catalog"');
    expect(view).not.toContain('>Add a profile</button>');
  });
});

describe('C6: Engines › Your catalog files', () => {
  const files = (props: Partial<Parameters<typeof CatalogFilesView>[0]>) => renderToStaticMarkup(createElement(CatalogFilesView, { files: [{ name: 'r9700-owner-builds.catalog.json', entries: 8 }], ...props }));
  it('lists each file with its entries and Remove, and offers Add a catalog file in plain words', () => {
    const html = files({});
    expect(html).toContain('<code class="sy-path">r9700-owner-builds.catalog.json</code><span class="faint">8 entries</span>');
    expect(html).toContain('>Remove</button>');
    expect(html).toContain('<input type="file" accept=".json,application/json" class="lc-file-input" aria-label="Add a catalog file"/>');
    expect(html).toContain('adding a file adds entries; it installs, downloads and starts nothing.');
    expect(files({ files: [] })).toContain('None yet.');
  });

  it('a file with problems: they are shown and nothing was written; a good one says what it added', () => {
    const bad = files({ result: { added: { name: 'mine.json', written: false, entries: 0, problems: ['model "x": source.repo must be "owner/name". It is left out.', 'It is not valid JSON, so nothing was written.'] } } });
    expect(bad).toContain('mine.json was not added; nothing was written:');
    expect(bad).toContain('<li>model &quot;x&quot;: source.repo must be &quot;owner/name&quot;. It is left out.</li>');
    expect(bad).toContain('role="alert"');
    expect(files({ result: { added: { name: 'mine.json', written: true, entries: 8, problems: [] } } })).toContain('Added mine.json: 8 entries.');
    expect(files({ result: { error: 'mine.json is in the catalog folder already.' } })).toContain('mine.json is in the catalog folder already.');
    expect(files({ result: { removed: 'mine.json' } })).toContain('Removed mine.json.');
    expect(files({ busy: 'add' })).toContain('Adding…');
  });
});

// ---------------------------------------------------------------------------------------------- starter models (2026-11-22)

const SHA = 'a'.repeat(64), REV = 'c'.repeat(40);
const ON_R = { on: 'AMD Radeon AI PRO R9700 (32 GB), Windows 11', card: { vendor: 'amd', deviceId: '7551' }, at: '2026-11-22', by: 'Lattice Aspect\'s own measurement on the owner\'s PC', build: 'llama.cpp build 12395 (winget, Vulkan)' };
const ON_N = { ...ON_R, on: 'NVIDIA GeForce RTX 4080 SUPER (16 GB), Windows 11', card: { vendor: 'nvidia', deviceId: '2702' } };
const ESTIMATE = { source: 'Example benchmark, not real', url: 'https://bench.example/runs/42', hardware: 'One Radeon AI PRO R9700, Linux', at: '2026-10-01', build: 'llama.cpp b6000, Vulkan', method: 'llama-bench, three runs averaged', speeds: [{ promptTokens: 512, prefillTokPerSec: 3000, decodeTokPerSec: 120 }] };
/** The four starter models as the shipped catalog has them (the fields the suggestions read), checked and linked as the
 * service does. */
const STARTER = {
  version: 1,
  engines: [{ id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'github-release', repo: 'ggml-org/llama.cpp', asset: 'llama-{tag}-bin-win-vulkan-x64.zip' } } }],
  models: [
    { id: 'q4', name: 'Qwen3.5 4B (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', source: { kind: 'huggingface', repo: 'unsloth/Qwen3.5-4B-GGUF', revision: REV }, files: [{ path: 'Qwen3.5-4B-Q4_K_M.gguf', role: 'model', bytes: 2740937888, sha256: SHA }] },
    { id: 'q9', name: 'Qwen3.5 9B (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', source: { kind: 'huggingface', repo: 'unsloth/Qwen3.5-9B-GGUF', revision: REV }, files: [{ path: 'Qwen3.5-9B-Q4_K_M.gguf', role: 'model', bytes: 5680522464, sha256: SHA }] },
    { id: 'oss', name: 'gpt-oss 20B (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', source: { kind: 'huggingface', repo: 'unsloth/gpt-oss-20b-GGUF', revision: REV }, files: [{ path: 'gpt-oss-20b-Q4_K_M.gguf', role: 'model', bytes: 11624759488, sha256: SHA }] },
    { id: 'q27', name: 'Qwen3.8 27B (Q6_K, 8-bit attention projections)', kind: 'text', quantization: 'Q6_K', contextTokens: 262144, defaultRoles: ['model', 'projector'], source: { kind: 'huggingface', repo: 'Frosty40/Qwen3.8-27B-GGUF', revision: REV },
      files: [{ path: 'Qwen3.8-27B-Q6_K-QKV8-MTP.gguf', role: 'model', bytes: 23183967552, sha256: SHA }, { path: 'Qwen3.8-27B-Q6_K-QKV8.gguf', role: 'alternate', bytes: 22732646784, sha256: SHA }, { path: 'mmproj-Qwen3.8-27B-F16.gguf', role: 'projector', bytes: 927607008, sha256: SHA }] },
  ],
  profiles: [
    { id: 'q4-32k', name: 'Qwen3.5 4B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'q4', hardware: { minVramGiB: 6 }, settings: { contextTokens: 32768, gpuLayers: 999 },
      measured: [{ ...ON_R, speeds: [{ promptTokens: 1617, decodeTokPerSec: 142.6 }, { promptTokens: 9558, prefillTokPerSec: 6464, decodeTokPerSec: 141.1 }] }, { ...ON_N, speeds: [{ promptTokens: 1617, decodeTokPerSec: 138.7 }, { promptTokens: 9558, prefillTokPerSec: 9477.2, decodeTokPerSec: 146.5 }] }] },
    { id: 'q9-32k', name: 'Qwen3.5 9B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'q9', hardware: { minVramGiB: 8 }, settings: { contextTokens: 32768, gpuLayers: 999 },
      measured: [{ ...ON_R, speeds: [{ promptTokens: 9558, prefillTokPerSec: 4016.8, decodeTokPerSec: 90.2 }] }, { ...ON_N, speeds: [{ promptTokens: 9558, prefillTokPerSec: 6034.6, decodeTokPerSec: 88.5 }] }] },
    { id: 'oss-32k', name: 'gpt-oss 20B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'oss', hardware: { minVramGiB: 16 }, settings: { contextTokens: 32768, gpuLayers: 999 }, measured: { ...ON_R, speeds: [{ promptTokens: 9556, prefillTokPerSec: 5643.5, decodeTokPerSec: 178.3 }] } },
    { id: 'oss-8k', name: 'gpt-oss 20B · 8,192 window', engine: 'llama-cpp-vulkan', model: 'oss', hardware: { minVramGiB: 14 }, settings: { contextTokens: 8192, gpuLayers: 999 }, measured: { ...ON_N, speeds: [{ promptTokens: 1615, decodeTokPerSec: 176.2 }] } },
    { id: 'q27-mtp', name: 'Qwen3.8 27B with MTP · 32,768 window', engine: 'llama-cpp-vulkan', model: 'q27', hardware: { minVramGiB: 28 }, settings: { contextTokens: 32768, gpuLayers: 999, speculative: { method: 'mtp' } },
      measured: { ...ON_R, speeds: [{ promptTokens: 1617, prefillTokPerSec: 743.1, decodeTokPerSec: 50.1 }, { promptTokens: 9558, prefillTokPerSec: 790, decodeTokPerSec: 47.7 }] } },
  ],
};
const gpu = (name: string, vendor: GpuFact['vendor'], deviceId: string, totalBytes: number, freeBytes: number): GpuFact => ({ id: `${vendor}-${deviceId}`, name, vendor, vendorId: null, deviceId, driver: null, integrated: { value: false, source: 'vulkaninfo' },
  dedicatedTotalBytes: { value: totalBytes, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: totalBytes - freeBytes, source: 'gpu-counters' }, dedicatedFreeBytes: { value: freeBytes, source: 'gpu-counters' } });
const machine = (...gpus: GpuFact[]): HardwareProfile => ({ at: new Date(Date.now() - 30_000).toISOString(), tookMs: 1, platform: 'win32', gpus, left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 30 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] });
const AMD32 = machine(gpu('AMD Radeon AI PRO R9700', 'amd', '7551', 31.86 * GIB, 31.5 * GIB));
const NV16 = machine(gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16376 * 1024 ** 2, 14 * GIB));
const GB8 = machine(gpu('AMD Radeon RX 7600', 'amd', '7480', 8 * GIB, 7.5 * GIB));
/** The starter catalog's report against a hardware reading, as GET /api/local/catalog answers it. */
const starterReport = (hw: HardwareProfile | null, extra?: object): CatalogReport => {
  const own = validateCatalogFile(STARTER, 'shipped');
  if (own.problems.length) throw new Error(own.problems.join('\n'));
  const parts: Parameters<typeof linkCatalog>[0][number][] = [{ origin: 'shipped', source: 'shipped', catalog: own.catalog }];
  if (extra) parts.push({ origin: 'user', source: 'estimate.json', catalog: validateCatalogFile(extra, 'user').catalog });
  return { catalog: judgeCatalog(linkCatalog(parts).catalog, hw), problems: [], folder: 'D:\\Data\\local-catalog', files: [], hardwareAt: hw?.at ?? null };
};
const suggested = (hw: HardwareProfile | null) => renderToStaticMarkup(createElement(SuggestionsView, { suggestions: catalogSuggestions(starterReport(hw), hw) }));
const rowsOf = (html: string) => [...html.matchAll(/aria-label="Suggested ([^"]+)"/g)].map((m) => m[1]).filter((x) => x !== 'models' && x !== 'for this PC');

describe('Starter models: every run of a profile as its own sheet', () => {
  it('two measured runs: each headed Measured with the card it ran on, both tables drawn', () => {
    const html = renderToStaticMarkup(createElement(RunsView, { p: { measured: STARTER.profiles[0]!.measured as MeasuredRun[] } }));
    expect(html.match(/<div class="lc-spec" aria-label="Measured">/g)).toHaveLength(2);
    expect(html).toContain('<span class="lc-run-kind">Measured</span><span class="lc-run-from">AMD Radeon AI PRO R9700 (32 GB), Windows 11</span>');
    expect(html).toContain('<span class="lc-run-kind">Measured</span><span class="lc-run-from">NVIDIA GeForce RTX 4080 SUPER (16 GB), Windows 11</span>');
    expect(html).toContain('<tr><td>9,558</td><td>6,464</td><td>141.1</td></tr>');
    expect(html).toContain('<tr><td>9,558</td><td>9,477.2</td><td>146.5</td></tr>');
    expect(html.indexOf('R9700')).toBeLessThan(html.indexOf('4080'));
    expect(html).not.toContain('Estimate');
    expect(html).not.toContain('lc-run-spilled');
  });

  it('a run that went over its card says so under its head, in the caution colour, with its speed then', () => {
    const over = { ...ON_N, servedWindow: 262144, vramGiB: 13.9, spilled: true, speeds: [{ promptTokens: 9558, decodeTokPerSec: 53.9 }] } as MeasuredRun;
    const html = renderToStaticMarkup(createElement(MeasuredView, { run: over }));
    expect(html).toContain('<span class="lc-run-from">NVIDIA GeForce RTX 4080 SUPER (16 GB), Windows 11</span></p><p class="sy-warn tiny lc-run-spilled">Over the card&#x27;s memory: about 54 tokens a second</p>');
    expect(html).toContain('<dt>Window</dt><dd>262,144 tokens served</dd>');
    expect(html).toContain('<dt>Video memory</dt><dd>13.9 GiB</dd>');
    expect(html).not.toContain('sy-ok');
  });

  it('a reported run: headed Estimate with its source as a link, its facts, the fixed line, a dashed sheet, never the ok colour', () => {
    const html = renderToStaticMarkup(createElement(RunsView, { p: { measured: { ...ON_R, speeds: [{ promptTokens: 512, decodeTokPerSec: 99 }] } as MeasuredRun, reported: ESTIMATE } }));
    const est = html.slice(html.indexOf('aria-label="Estimate"'));
    expect(html.indexOf('aria-label="Measured"')).toBeLessThan(html.indexOf('aria-label="Estimate"'));
    expect(html).toContain('<div class="lc-spec lc-est" aria-label="Estimate">');
    expect(est).toContain('<span class="lc-run-kind sy-warn">Estimate</span>');
    expect(est).toContain('from <a href="https://bench.example/runs/42" target="_blank" rel="noreferrer" title="https://bench.example/runs/42">Example benchmark, not real</a>');
    expect(est).toContain('<dt>Hardware</dt><dd>One Radeon AI PRO R9700, Linux</dd>');
    expect(est).toContain('<dt>Published</dt><dd>2026-10-01</dd>');
    expect(est).toContain('<dt>Build</dt><dd>llama.cpp b6000, Vulkan</dd>');
    expect(est).toContain('<dt>Method</dt><dd>llama-bench, three runs averaged</dd>');
    expect(est).toContain('<tr><td>512</td><td>3,000</td><td>120</td></tr>');
    expect(est).toContain(`<p class="faint tiny lc-est-line">${ESTIMATE_LINE}</p>`);
    expect(ESTIMATE_LINE).toBe('From a published benchmark on other hardware. Your PC will differ.');
    expect(est).not.toContain('sy-ok');
    expect(est).not.toMatch(/<dt>(When|By)<\/dt>/);
    // a profile with neither still says so
    expect(renderToStaticMarkup(createElement(RunsView, { p: {} }))).toBe('<p class="faint tiny">Not measured.</p>');
  });

  it('the Servers tab draws a profile\'s runs in its row', () => {
    const html = profiles(starterReport(AMD32));
    const row27 = row(html, 'Profile Qwen3.8 27B with MTP · 32,768 window');
    expect(row27).toContain('speculative decoding: MTP');
    expect(row27).toContain('<tr><td>1,617</td><td>743.1</td><td>50.1</td></tr>');
    expect(row(html, 'Profile Qwen3.5 4B · 32,768 window').match(/aria-label="Measured"/g)).toHaveLength(2);
  });
});

describe('Starter models: Suggested for this PC', () => {
  it('a 32 GiB AMD card: all four, largest first, each measured on this card, with its size, its figure at its window, and the window it fits here', () => {
    const html = suggested(AMD32);
    expect(html).toContain('<h4>Suggested for this PC</h4>');
    expect(rowsOf(html)).toEqual(['Qwen3.8 27B (Q6_K, 8-bit attention projections)', 'gpt-oss 20B (Q4_K_M)', 'Qwen3.5 9B (Q4_K_M)', 'Qwen3.5 4B (Q4_K_M)']);
    const r27 = row(html, 'Suggested Qwen3.8 27B (Q6_K, 8-bit attention projections)');
    expect(r27).toContain('<span class="lc-sugg-size" title="Size to download">22.5 GiB</span>');
    expect(r27).toContain('<span class="lc-sugg-fig">about 48 tokens a second at a 32,768 window</span><span class="faint">, measured on this card</span>');
    // these stand-in runs carry no memory figure: the window they ran at on this card is the one known to fit
    expect(r27).toContain('<span class="lc-sugg-win" title="32,768 tokens is the largest window measured to fit your AMD Radeon AI PRO R9700 with every layer on it.">fits 32,768 here</span>');
    expect(r27).toContain('>Download</button>');
    expect(row(html, 'Suggested gpt-oss 20B (Q4_K_M)')).toContain('about 178 tokens a second at a 32,768 window</span><span class="faint">, measured on this card');
    expect(row(html, 'Suggested Qwen3.5 4B (Q4_K_M)')).toContain('about 141 tokens a second at a 32,768 window</span><span class="faint">, measured on this card');
    expect(html).toContain('The Catalog list below shows every model in the catalog.');
    expect(html).not.toContain('sy-ok');
  });

  it('a 16 GiB NVIDIA card: the 27B left out, gpt-oss\'s figure at its 8,192 window, and no window yet known to fit it here', () => {
    const html = suggested(NV16);
    expect(rowsOf(html)).toEqual(['gpt-oss 20B (Q4_K_M)', 'Qwen3.5 9B (Q4_K_M)', 'Qwen3.5 4B (Q4_K_M)']);
    const oss = row(html, 'Suggested gpt-oss 20B (Q4_K_M)');
    expect(oss).toContain('<span class="lc-sugg-speed" title="Measured at 8,192, shorter than the 32,768 it will use: none was measured at 32,768."><span class="lc-sugg-fig">about 176 tokens a second at an 8,192 window</span><span class="faint">, measured on this card');
    expect(oss).toContain('>32,768, fit not known</span>');
    expect(row(html, 'Suggested Qwen3.5 4B (Q4_K_M)')).toContain('about 147 tokens a second at a 32,768 window');
    expect(row(html, 'Suggested Qwen3.5 4B (Q4_K_M)')).toContain('>fits 32,768 here</span>');
    expect(html).toContain('The catalog holds 1 more model: the Catalog list below shows them all.');
  });

  it('an 8 GiB card of the same maker: the two small ones, measured on another card', () => {
    const html = suggested(GB8);
    expect(rowsOf(html)).toEqual(['Qwen3.5 9B (Q4_K_M)', 'Qwen3.5 4B (Q4_K_M)']);
    expect(row(html, 'Suggested Qwen3.5 9B (Q4_K_M)')).toContain('about 90 tokens a second at a 32,768 window</span><span class="faint">, measured on another card');
    expect(html).toContain('The catalog holds 2 more models: the Catalog list below shows them all.');
  });

  it('no hardware reading: every model with a profile, largest first, without "this card", and says the PC has not been read', () => {
    const html = suggested(null);
    expect(rowsOf(html)).toHaveLength(4);
    expect(html).not.toContain('this card');
    expect(html).not.toContain('another card');
    expect(row(html, 'Suggested Qwen3.5 4B (Q4_K_M)')).toContain('about 141 tokens a second at a 32,768 window</span><span class="faint">, measured</span>');
    expect(row(html, 'Suggested Qwen3.5 4B (Q4_K_M)')).toContain('<span class="lc-sugg-win">32,768 window</span>');
    expect(html).toContain('This PC has not been read yet, so nothing is matched against its cards');
  });

  it('a profile with only a reported run is suggested as an estimate, never in the ok colour', () => {
    const extra = { version: 1, models: [{ id: 'est', name: 'Estimated model', kind: 'text', source: { kind: 'huggingface', repo: 'u/est', revision: REV }, files: [{ path: 'est.gguf', role: 'model', bytes: 3 * GIB, sha256: SHA }] }],
      profiles: [{ id: 'est-8k', name: 'Estimated · 8,192 window', engine: 'llama-cpp-vulkan', model: 'est', settings: { contextTokens: 8192 }, reported: ESTIMATE }] };
    const html = renderToStaticMarkup(createElement(SuggestionsView, { suggestions: catalogSuggestions(starterReport(AMD32, extra), AMD32) }));
    expect(row(html, 'Suggested Estimated model')).toContain('about 120 tokens a second at an 8,192 window</span><span class="faint">, estimated from Example benchmark, not real');
    expect(html).not.toContain('sy-ok');
  });

  it('the window chips say how each need is known: measured on this card or another, between two measurements, an estimate, or went over this card', () => {
    const card = { id: 'nvidia-2702', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia' as const, totalBytes: 16376 * 1024 ** 2, freeBytes: 14 * GIB, integrated: false };
    const at = (on: object, servedWindow: number, vramGiB: number, spilled?: boolean) => ({ ...on, servedWindow, vramGiB, ...(spilled ? { spilled } : {}), speeds: [{ promptTokens: 9558, decodeTokPerSec: spilled ? 53.9 : 140 }] });
    const several = { id: 'q4-all', name: 'Qwen3.5 4B · several windows', engine: 'llama-cpp-vulkan', model: 'q4', settings: { contextTokens: 32768 }, measured: [at(ON_N, 32768, 3.7), at(ON_R, 131072, 7.3), at(ON_N, 262144, 13.9, true)] };
    const own = validateCatalogFile({ ...STARTER, profiles: [...STARTER.profiles, several] }, 'shipped');
    expect(own.problems).toEqual([]);
    const profiles = judgeCatalog(linkCatalog([{ origin: 'shipped', source: 'shipped', catalog: own.catalog }]).catalog, NV16).profiles.filter((p) => p.model === 'q4');
    const ladder = windowLadder({ bytes: 2740937888, catalogMax: 262144, profiles, card, hw: NV16 });
    expect(ladder.options.map(windowChip)).toEqual(['262,144 · went over this card when measured', '131,072 · fits · measured on another card', '65,536 · fits · estimate between two measurements', '32,768 · fits · measured on this card']);
  });

  it('the walk\'s own form of it: no heading, and the more line points at the Models tab', () => {
    const html = renderToStaticMarkup(createElement(SuggestionsView, { bare: true, suggestions: catalogSuggestions(starterReport(NV16), NV16) }));
    expect(html).not.toContain('<h4>');
    expect(html).toContain('Suggested for this PC, from the catalog:');
    expect(html).toContain('the Catalog list on the Models tab shows them all.');
  });

  it('a model already on this PC is not offered for download (2026-11-23): its size reads "on this PC" and it offers Set it up', () => {
    const q4 = starterReport(AMD32).catalog.models.find((m) => m.id === 'q4')!;
    const main = q4.files.find((f) => f.role === 'model')!;
    const library = { at: '', tookMs: 1, folders: [], download: null, notes: [], set: null, models: [{ id: 'm', folder: 'D:\\M', path: `D:\\M\\${main.path}`, relative: main.path, fileName: main.path, format: 'gguf' as const, role: 'model' as const, bytes: main.bytes, parts: { found: 1, expected: null }, modifiedAt: '', header: null, usedBy: [] }] };
    const s = catalogSuggestions(starterReport(AMD32), AMD32, library);
    const html = renderToStaticMarkup(createElement(SuggestionsView, { suggestions: s, onSetUp: () => undefined }));
    expect(row(html, `Suggested ${q4.name}`)).toContain('>on this PC</span>');
    expect(row(html, `Suggested ${q4.name}`)).toContain('>Set it up</button>');
    expect(html).not.toContain(`aria-label="Download ${q4.name}"`);
    // without a way to set it up (the walk's list), it says so and offers nothing to fetch
    expect(row(renderToStaticMarkup(createElement(SuggestionsView, { suggestions: s })), `Suggested ${q4.name}`)).toContain('>On this PC</span>');
  });

  it('the 27B\'s Download form: the projector ticked as its default, the file without the MTP head offered unticked by name', () => {
    const q27 = starterReport(AMD32).catalog.models.find((m) => m.id === 'q27')!;
    const form = renderToStaticMarkup(createElement(CatalogDownload, { m: q27, folders: ['D:\\Models'], onClose: () => undefined }));
    expect(form).toMatch(/<input type="checkbox" checked=""\/> Vision projector/);
    expect(form).toMatch(/<input type="checkbox"\/> Alternate model file \(Qwen3\.8-27B-Q6_K-QKV8\.gguf\)/);
    expect(form).toContain('2 files, 22.5 GiB, each checked against the SHA-256 the catalog gives');
  });

  it('M4 & P3: launchPrefill passes file identity and respects build capabilities for --flash-attn (capable vs unsupported vs unread)', () => {
    const q4Sha = '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4';
    const q4Bytes = 2740937888;
    const busyR9700: HardwareProfile = {
      at: '2026-11-24T00:00:00Z', tookMs: 1, platform: 'win32',
      gpus: [{
        id: 'amd-7551', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', vendorId: '1002', deviceId: '7551', driver: null,
        integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: false, source: 'display-config' },
        dedicatedTotalBytes: { value: 32624 * 1024 ** 2, source: 'dxgi-registry' },
        dedicatedUsedBytes: { value: 32624 * 1024 ** 2 - 12481998848, source: 'gpu-counters' },
        dedicatedFreeBytes: { value: 12481998848, source: 'gpu-counters' },
      }],
      left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } },
      routes: [{ name: 'Vulkan', state: 'available', evidence: 'vulkan-1.dll', source: 'system32' }], sources: [], notes: [],
    };
    const q4Model: Placed<CatalogModel> = {
      id: 'qwen35-4b', name: 'Qwen3.5 4B (Q4_K_M)', kind: 'text', origin: 'shipped', from: 'shipped',
      source: { kind: 'huggingface', repo: 'unsloth/Qwen3.5-4B-GGUF', revision: REV },
      files: [{ path: 'Qwen3.5-4B-Q4_K_M.gguf', role: 'model', bytes: q4Bytes, sha256: q4Sha }],
      contextTokens: 262144,
    };
    const q4Prof: Judged<CatalogProfile> = {
      id: 'q4-131k', name: 'Qwen3.5 4B · 131,072 window', engine: 'llama-cpp-vulkan', model: 'qwen35-4b',
      settings: { contextTokens: 131072, gpuLayers: 999, concurrentRequests: 1 },
      origin: 'shipped', from: 'shipped', verdict: { applies: true, why: '' },
      measured: { on: 'R9700', at: '2026-11-22', by: 'test', build: 'b12395', card: { vendor: 'amd', deviceId: '7551' }, servedWindow: 131072, vramGiB: 6.94 },
    };
    const q4Lib: LibraryModel = {
      ...lib('Qwen3.5-4B-Q4_K_M.gguf', q4Bytes),
      header: {
        state: 'read', readBytes: 4096,
        facts: { version: 3, architecture: 'qwen35', name: 'Qwen3.5 4B', sizeLabel: '4B', parameters: 4e9, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 262144, layers: 32, kvHeads: 1, keyLength: 256, valueLength: 256, tensorCount: 1, headerBytes: 4096, splitCount: null, kind: 'model', hybrid: true, notes: [] },
      },
    };
    const catRep = report({}, { models: [q4Model], profiles: [q4Prof] });
    // 1. Capable build (--flash-attn [on|off|auto] read): matches A2a-qwen35-4b-256k -> 262,144 + flashAttention: 'on'
    const capable = launchPrefill(q4Prof, q4Model, [q4Lib], {
      hardware: busyR9700, catalog: catRep,
      capabilities: { flags: ['--flash-attn'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: '2026-11-24T00:00:00Z' },
    });
    expect(capable.input.contextTokens).toBe(262144);
    expect(capable.input.flashAttention).toBe('on');
    expect(capable.windows?.options.find((o) => o.tokens === 262144)?.label).toContain('measured on this card');

    // 2. Old build without --flash-attn values (flashAttention: false): NEVER sets flashAttention (even if profile named 'on')
    const oldBuild = launchPrefill({ ...q4Prof, settings: { ...q4Prof.settings, flashAttention: 'on' } }, q4Model, [q4Lib], {
      hardware: busyR9700, catalog: catRep,
      capabilities: { flags: ['--flash-attn'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: false, at: '2026-11-24T00:00:00Z' },
    });
    expect(oldBuild.input.flashAttention).toBeUndefined();
    expect(oldBuild.lines.some((l) => /does not list --flash-attn values/.test(l))).toBe(true);

    // 3. Help unread (capabilities omitted): does not claim -fa on hold or emit flashAttention, and says so in lines
    const unread = launchPrefill(q4Prof, q4Model, [q4Lib], { hardware: busyR9700, catalog: catRep });
    expect(unread.input.flashAttention).toBeUndefined();
    expect(unread.lines.some((l) => /--help has not been read yet/.test(l))).toBe(true);
  });

  it('R2: windowChip and ProfilesView label tight windows "tight, may spill" with the one-sentence note', () => {
    const rtx4080: HardwareProfile = {
      at: '2026-11-24T00:00:00Z', tookMs: 1, platform: 'win32', left: [], routes: [], sources: [], notes: [],
      gpus: [{ id: 'nv', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 16376 * 1024 ** 2, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: Math.round(4.42 * GIB), source: 'nvidia-smi' }, dedicatedFreeBytes: { value: Math.round(11.263 * GIB), source: 'nvidia-smi' } }],
      memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } },
    };
    const llamaFacts = { version: 3, architecture: 'llama', name: 'Llama 3.1 8B', sizeLabel: '8B', quantization: 'Q4_K_M', quantSource: 'header' as const, contextLength: 131072, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, parameters: 8e9, tensorCount: 291, headerBytes: 4096, splitCount: null, kind: null, notes: [] };
    const lad = windowLadder({ bytes: 4920739200, facts: llamaFacts, card: fitCards(rtx4080)[0]!, hw: rtx4080, wide: true });
    const w32 = lad.options.find((o) => o.tokens === 32768)!;
    expect(w32.tight).toBe(true);
    expect(windowChip(w32)).toBe('32,768 · tight, may spill · estimate');
    const prefill = { key: 9, from: 'Llama 3.1 8B', input: { contextTokens: 16384 }, lines: [], windows: { note: lad.note, options: lad.options.map((o) => ({ tokens: o.tokens, label: windowChip(o), ...(o.tight ? { tight: true as const } : {}) })) } };
    const view = renderToStaticMarkup(createElement(ProfilesView, { report: { backends: BACKENDS, profiles: [] }, prefill }));
    expect(view).toContain('lp-win-tight');
    expect(view).toContain('32,768 · tight, may spill · estimate');
    expect(view).toContain('Tight, may spill: the estimate is within its 0.5 GiB error');
  });

  it('D1: launchPrefill and ProfilesView leave Window unset and disable Save when only 4,096 is tight (8.3 GiB on 4080 @ 11.26 GiB free)', () => {
    const rtx4080: HardwareProfile = {
      at: '2026-11-24T00:00:00Z', tookMs: 1, platform: 'win32', left: [], routes: [], sources: [], notes: [],
      gpus: [{ id: 'nv', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 16376 * 1024 ** 2, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: Math.round(4.42 * GIB), source: 'nvidia-smi' }, dedicatedFreeBytes: { value: Math.round(11.26 * GIB), source: 'nvidia-smi' } }],
      memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } },
    };
    const tightBytes = Math.round(8.3 * GIB);
    const llamaFacts = { version: 3, architecture: 'llama', name: 'Llama 8.3G', sizeLabel: '8B', quantization: 'Q6_K', quantSource: 'header' as const, contextLength: 131072, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, parameters: 8e9, tensorCount: 291, headerBytes: 4096, splitCount: null, kind: null, notes: [] };
    const tightModel: Placed<CatalogModel> = {
      id: 'llama-83', name: 'Llama 8.3G', kind: 'text', quantization: 'Q6_K', contextTokens: 131072,
      source: { kind: 'huggingface', repo: 'example/llama', revision: 'a'.repeat(40) },
      files: [{ path: 'Llama-8.3G.gguf', role: 'model', bytes: tightBytes }],
      origin: 'shipped', from: 'shipped',
    };
    const tightProf: Judged<CatalogProfile> = {
      id: 'llama-83-p', name: 'Llama 8.3G (Vulkan)', engine: 'llama-cpp-vulkan', model: 'llama-83',
      settings: { contextTokens: 32768, gpuLayers: 999, concurrentRequests: 1 },
      origin: 'shipped', from: 'shipped', verdict: { applies: true, why: '' },
    };
    const tightLib: LibraryModel = {
      id: 'llama-83', folder: 'F:\\Models', path: 'F:\\Models\\Llama-8.3G.gguf', relative: 'Llama-8.3G.gguf',
      fileName: 'Llama-8.3G.gguf', format: 'gguf', role: 'model', bytes: tightBytes,
      parts: { found: 1, expected: null }, modifiedAt: '2026-11-24T00:00:00Z', usedBy: [],
      header: { state: 'read', readBytes: 4096, facts: llamaFacts },
    };
    const catRep = report({}, { models: [tightModel], profiles: [tightProf] });
    const prefill = launchPrefill(tightProf, tightModel, [tightLib], {
      hardware: rtx4080, catalog: catRep,
      capabilities: { flags: ['--flash-attn'], specTypes: [], kvTypes: [], loadModes: [], flashAttention: true, at: '2026-11-24T00:00:00Z' },
    });
    expect(prefill.input.contextTokens).toBeUndefined();
    expect(prefill.windows?.needsChoice).toBe(true);
    expect(prefill.windows?.note).toMatch(/^No starting window was set: No window fits your NVIDIA GeForce RTX 4080 SUPER plainly; only 4,096 tokens fits, and it is tight, may spill/);
    expect(prefill.windows?.options.find((o) => o.tokens === 4096)).toEqual({ tokens: 4096, label: '4,096 · tight, may spill · estimate', tight: true });

    const view = renderToStaticMarkup(createElement(ProfilesView, { report: { backends: BACKENDS, profiles: [] }, prefill: { key: 10, ...prefill } }));
    expect(view).toContain('placeholder="choose a window"');
    expect(view).toContain('No starting window was set:');
    expect(view).toContain('4,096 · tight, may spill · estimate');
    expect(view).toContain('No window fits this card plainly, so none was set. Pick a window above (or enter one) to save this profile, or choose a smaller model.');
    expect(view).toMatch(/<button type="submit" class="btn sm primary" disabled="">Save<\/button>/);
  });
});
