import { describe, it, expect } from 'vitest';
import { articleFor, bestRunFor, figureWords, heldRuns, linkCatalog, matchHardware, judgeCatalog, measuredRuns, profileRuns, reportedRuns, runHeadline, validateCatalogFile, type Catalog, type CatalogEngine, type CatalogProfile } from './local-catalog';
import type { GpuFact, HardwareProfile } from './local-hardware';
import { LOCAL_MODEL_NOT_FETCHED, catalogSet } from './local-hub';

/** The local models catalog (cockpit plan C1, 2026-11-21): its validation, linking and hardware matching. */

const GIB = 1024 ** 3;
const SHA = 'a'.repeat(64), REV = 'b'.repeat(40);
const ENGINE = { id: 'llama-x', name: 'llama.cpp x', kind: 'llama-cpp', homepage: 'https://github.com/ggml-org/llama.cpp', native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'github-release', repo: 'ggml-org/llama.cpp', asset: 'llama-{tag}-bin-win-vulkan-x64.zip' } } };
const CONTAINER = { id: 'box', name: 'A box', kind: 'llama-cpp', homepage: 'https://github.com/someone/box', container: { image: 'docker.io/someone/box:rocm-10.0', gpu: 'amd-wsl-bridge', bridge: { libdxcore: '/usr/lib/libdxcore.so', librocdxg: '/usr/lib/librocdxg.so', didsConf: '/usr/share/rocdxg/dids.conf' }, command: ['llama-server'], env: { HSA_ENABLE_DXG_DETECTION: '1' } } };
const MODEL = { id: 'qwen-small', name: 'Qwen small', kind: 'text', source: { kind: 'huggingface', repo: 'someone/qwen-small-GGUF', revision: REV }, files: [{ path: 'q4/qwen-small-Q4_K_M.gguf', role: 'model', bytes: 5 * GIB, sha256: SHA.toUpperCase() }] };
const MEASURED = { on: 'one Radeon AI PRO R9700', at: '2026-11-21', by: 'a tester', build: 'b7000', servedWindow: 32768, speeds: [{ promptTokens: 512, prefillTokPerSec: 900.5, decodeTokPerSec: 30 }] };
const PROFILE = { id: 'qwen-small-vulkan', name: 'Qwen small on Vulkan', engine: 'llama-x', model: 'qwen-small', settings: { contextTokens: 32768, gpuLayers: 99, kvCacheType: 'q8_0', flashAttention: 'on', speculative: { method: 'mtp', draftTokens: 3 }, extraArgs: ['--jinja'] }, measured: MEASURED };

const one = (kind: 'engines' | 'models' | 'profiles', entry: unknown, origin: 'shipped' | 'user' = 'user') => validateCatalogFile({ version: 1, [kind]: [entry] }, origin);
const merge = <T extends object>(base: T, path: string[], value: unknown): T => {
  const copy = structuredClone(base) as Record<string, unknown>;
  let at = copy;
  for (const k of path.slice(0, -1)) at = at[k] as Record<string, unknown>;
  if (value === undefined) delete at[path[path.length - 1]!]; else at[path[path.length - 1]!] = value;
  return copy as T;
};

describe('Catalog: the file', () => {
  it('a good file yields every entry, rebuilt from the fields it knows (unknown ones dropped, hashes lower-cased)', () => {
    const r = validateCatalogFile({ version: 1, engines: [{ ...ENGINE, extra: 'ignored' }, CONTAINER], models: [MODEL], profiles: [PROFILE], comment: 'ignored too' }, 'user');
    expect(r.problems).toEqual([]);
    expect(r.catalog.engines.map((e) => e.id)).toEqual(['llama-x', 'box']);
    expect(r.catalog.engines[0]).not.toHaveProperty('extra');
    expect(r.catalog.models[0]!.files[0]!.sha256).toBe(SHA);
    expect(r.catalog.profiles[0]!.settings).toEqual(PROFILE.settings);
    expect(r.catalog.profiles[0]!.measured).toEqual(MEASURED);
  });

  it('refuses a file that is not a catalog of this version, whole', () => {
    expect(validateCatalogFile([], 'user').problems).toEqual(['It is not a catalog: the file must hold one JSON object, { "version": 1, ... }.']);
    expect(validateCatalogFile({ engines: [ENGINE] }, 'user')).toEqual({ catalog: { engines: [], models: [], profiles: [] }, problems: ['It names no version; this build reads catalog version 1 only, so nothing in it is used.'] });
    expect(validateCatalogFile({ version: 2, engines: [ENGINE] }, 'user').problems[0]).toMatch(/^Its version is 2;/);
    expect(validateCatalogFile({ version: 1, engines: 'x' }, 'user').problems).toEqual(['"engines" must be a list; none of it is used.']);
  });

  it('one bad entry is left out, named, and the rest of the file stands', () => {
    const r = validateCatalogFile({ version: 1, engines: [ENGINE, { ...ENGINE, id: 'bad', homepage: 'http://x.example/' }, 'not an object'], models: [MODEL] }, 'user');
    expect(r.catalog.engines.map((e) => e.id)).toEqual(['llama-x']);
    expect(r.catalog.models).toHaveLength(1);
    expect(r.problems).toEqual(['engine "bad": homepage must be an https:// address. It is left out.', 'engine number 3: the entry must be an object. It is left out.']);
  });

  it('reads at most 200 entries of a kind, and says so', () => {
    const engines = Array.from({ length: 205 }, (_, i) => ({ ...ENGINE, id: `e${i}` }));
    const r = validateCatalogFile({ version: 1, engines }, 'user');
    expect(r.catalog.engines).toHaveLength(200);
    expect(r.problems).toEqual(['"engines" has 205 entries; only the first 200 are read.']);
  });

  it('never throws, whatever it is given', () => {
    for (const raw of [null, undefined, 1, 'x', { version: 1, engines: [null, 1, [], { id: {} }] }, { version: 1, profiles: [{ settings: null }] }, { version: 1, models: [{ files: 'x' }] }]) expect(() => validateCatalogFile(raw, 'user')).not.toThrow();
  });
});

describe('Catalog: each rule accepted and refused', () => {
  const engineCases: Array<[string, string[], unknown, RegExp | null]> = [
    ['id upper case', ['id'], 'Llama', /id must be lower-case/],
    ['id too long', ['id'], 'a'.repeat(65), /id must be/],
    ['id with dots and dashes', ['id'], 'llama.cpp-vulkan_1', null],
    ['name empty', ['name'], ' ', /name must be some text/],
    ['name with a line break', ['name'], 'a\nb', /control character/],
    ['name too long', ['name'], 'n'.repeat(121), /longer than 120/],
    ['kind unknown', ['kind'], 'llamafile', /kind must be one of/],
    ['kind comfyui', ['kind'], 'comfyui', null],
    ['homepage with a user name', ['homepage'], 'https://someone:pw@example.com/x', /user name or password/],
    ['id with two dots together', ['id'], 'a..b', /no "\.\."/],
    ['id ending in a dot', ['id'], 'llama.', /no dot at the end/],
    ['homepage not an address', ['homepage'], 'github.com', /not an address/],
    ['notes too many', ['notes'], Array(11).fill('n'), /at most 10 lines/],
    ['note too long', ['notes'], ['n'.repeat(301)], /longer than 300/],
    ['binary with a folder', ['native', 'binary'], 'bin/llama-server.exe', /bare file name/],
    ['binary with a backslash', ['native', 'binary'], 'bin\\llama-server.exe', /bare file name/],
    ['route unknown', ['native', 'route'], 'metal', /route must be one of/],
    ['asset with two tags', ['native', 'source', 'asset'], 'llama-{tag}-{tag}.zip', /at most once/],
    ['asset with no tag', ['native', 'source', 'asset'], 'ComfyUI_windows_portable_nvidia.7z', null],
    ['asset with a folder', ['native', 'source', 'asset'], 'x/llama-{tag}.zip', /bare file name/],
    ['repo not owner/name', ['native', 'source', 'repo'], 'llama.cpp', /owner\/name/],
    ['repo climbing out', ['native', 'source', 'repo'], '../x', /owner\/name/],
    ['source winget', ['native', 'source'], { kind: 'winget', packageId: 'ggml.llamacpp' }, null],
    ['winget id with a space', ['native', 'source'], { kind: 'winget', packageId: 'ggml llamacpp' }, /winget id/],
    ['installer page over http', ['native', 'source'], { kind: 'installer-page', url: 'http://ollama.com/download' }, /https/],
    ['source kind unknown', ['native', 'source'], { kind: 'zip', url: 'https://x' }, /source.kind must be/],
    ['hardware vendor unknown', ['hardware'], { vendor: 'apple' }, /vendor must be one of/],
    ['hardware device id not hex', ['hardware'], { deviceIds: ['75z1'] }, /PCI device id/],
    ['hardware device id upper case is lowered', ['hardware'], { deviceIds: ['7A51'] }, null],
    ['hardware cards zero', ['hardware'], { cards: 0 }, /cards must be a whole number from 1/],
    ['hardware memory not positive', ['hardware'], { minVramGiB: 0 }, /above 0/],
  ];
  for (const [what, path, value, refused] of engineCases) {
    it(`engine: ${what}`, () => {
      const r = one('engines', merge(ENGINE, path, value));
      if (refused) { expect(r.catalog.engines).toEqual([]); expect(r.problems.join('\n')).toMatch(refused); } else expect(r.problems).toEqual([]);
    });
  }

  it('engine: exactly one of native, container and linked', () => {
    expect(one('engines', { ...ENGINE, container: CONTAINER.container }).problems[0]).toMatch(/exactly one of native, container and linked/);
    expect(one('engines', merge(ENGINE, ['native'], undefined)).problems[0]).toMatch(/exactly one of native, container and linked/);
    expect(one('engines', { ...ENGINE, linked: { endpoint: 'strata' } }).problems[0]).toMatch(/exactly one of native, container and linked/);
    expect(one('engines', { ...CONTAINER, linked: { endpoint: 'strata' } }).problems[0]).toMatch(/exactly one of native, container and linked/);
    expect(one('engines', { ...ENGINE, hardware: { deviceIds: ['7A51'] } }).catalog.engines[0]!.hardware).toEqual({ deviceIds: ['7a51'] });
  });

  // cockpit plan C6: a server the owner starts through their own settings
  const LINKED = { id: 'strata-r9700', name: 'Strata on the R9700', kind: 'strata', homepage: 'https://github.com/someone/strata', hardware: { vendor: 'amd', deviceIds: ['7551'], minVramGiB: 30 }, linked: { endpoint: 'strata-flash-next' } };
  it('engine: linked names an endpoint by the endpoints\' own id rule, and nothing else of it is kept', () => {
    const r = one('engines', { ...LINKED, linked: { endpoint: 'strata-flash-next', command: 'start.ps1', cwd: 'F:\\x' } });
    expect(r.problems).toEqual([]);
    expect(r.catalog.engines[0]).toEqual({ ...LINKED, linked: { endpoint: 'strata-flash-next' } });
    for (const bad of ['Strata', 'strata_flash', 'a'.repeat(41), '-strata', 'strata.next', '', 7]) {
      expect(one('engines', { ...LINKED, linked: { endpoint: bad } }).problems.join('\n')).toMatch(/linked\.endpoint must be an endpoint id from your settings/);
    }
    expect(one('engines', { ...LINKED, linked: { endpoint: 'a'.repeat(40) } }).problems).toEqual([]);
    expect(one('engines', { ...LINKED, linked: 'strata-flash-next' }).problems.join('\n')).toMatch(/linked must be an object/);
  });

  it('engine: a linked engine is refused in the shipped catalog', () => {
    expect(one('engines', LINKED, 'shipped')).toEqual({ catalog: { engines: [], models: [], profiles: [] }, problems: ['engine "strata-r9700": a linked engine names one person\'s own server, so it never ships. It is left out.'] });
  });

  it('engine: a linked engine gets the usual hardware verdict from its own hardware', () => {
    const e = one('engines', LINKED).catalog.engines[0]!;
    const gpu = (deviceId: string, vendor: 'amd' | 'nvidia', gib: number): GpuFact => ({ id: deviceId, name: 'A card', vendor, vendorId: null, deviceId, driver: null, integrated: { value: false, source: 'name' }, dedicatedTotalBytes: { value: gib * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } });
    const pc = (gpus: GpuFact[]): HardwareProfile => ({ at: '2026-11-22T10:00:00.000Z', tookMs: 1, platform: 'win32', gpus, left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: null, source: 'none' } }, routes: [], sources: [], notes: [] });
    const judged = (p: HardwareProfile | null) => judgeCatalog({ engines: [{ ...e, origin: 'user', from: 'mine.json' }], models: [], profiles: [] }, p).engines[0]!.verdict;
    expect(judged(pc([gpu('7551', 'amd', 31.7)]))).toEqual({ applies: true, why: 'Needs an AMD card (device 7551) with at least 30 GiB; this PC has one with 31.7 GiB.' });
    expect(judged(pc([gpu('2702', 'nvidia', 16)])).applies).toBe(false);
    expect(judged(null).applies).toBeNull();
  });

  const containerCases: Array<[string, string[], unknown, RegExp | null]> = [
    ['image with no tag or digest', ['container', 'image'], 'docker.io/someone/box', /tag or an @sha256: digest/],
    ['image by digest', ['container', 'image'], `docker.io/someone/box@sha256:${'c'.repeat(64)}`, null],
    ['image with a registry port and a tag', ['container', 'image'], 'localhost:5000/box:1.0', null],
    ['image with upper case', ['container', 'image'], 'docker.io/Someone/box:1', /not an image reference/],
    ['image with a shell character', ['container', 'image'], 'box:1;rm', /not an image reference/],
    ['image with a short digest', ['container', 'image'], 'box@sha256:abc', /not an image reference/],
    ['bridge missing', ['container', 'bridge'], undefined, /container.bridge/],
    ['bridge path relative', ['container', 'bridge', 'libdxcore'], 'usr/lib/libdxcore.so', /absolute path/],
    ['bridge path climbing', ['container', 'bridge', 'didsConf'], '/usr/../etc/x', /absolute path/],
    ['bridge with gpu nvidia', ['container', 'gpu'], 'nvidia', /only for gpu amd-wsl-bridge/],
    ['gpu unknown', ['container', 'gpu'], 'intel', /gpu must be one of/],
    ['command empty', ['container', 'command'], [], /1 to 40 items/],
    ['command a shell', ['container', 'command'], ['bash', '-c', 'x'], /through a shell/],
    ['command with a shell character', ['container', 'command'], ['llama-server', '--x&&y'], /character a shell would act on/],
    ['port out of range', ['container', 'port'], 70000, /port must be a whole number/],
    ['env name lower case', ['container', 'env'], { path: '/x' }, /upper-case/],
    ['env name a credential', ['container', 'env'], { HF_TOKEN: 'x' }, /looks like a credential/],
    ['env name the app\'s own', ['container', 'env'], { AGENTIC_OS_X: '1' }, /app's own/],
    ['env value with a shell character', ['container', 'env'], { X: '$(whoami)' }, /shell/],
    ['checked too long', ['container', 'checked'], 'c'.repeat(301), /longer than 300/],
  ];
  for (const [what, path, value, refused] of containerCases) {
    it(`container: ${what}`, () => {
      let entry = merge(CONTAINER, path, value);
      if (what === 'bridge with gpu nvidia') entry = merge(entry, ['container', 'gpu'], 'nvidia');
      const r = one('engines', entry);
      if (refused) { expect(r.catalog.engines).toEqual([]); expect(r.problems.join('\n')).toMatch(refused); } else expect(r.problems).toEqual([]);
    });
  }

  const modelCases: Array<[string, string[], unknown, RegExp | null]> = [
    ['revision short', ['source', 'revision'], 'abc', /40 hexadecimal/],
    ['source not huggingface', ['source', 'kind'], 'civitai', /huggingface/],
    ['no files', ['files'], [], /1 to 64 files/],
    ['65 files', ['files'], Array.from({ length: 65 }, (_, i) => ({ path: `f${i}.gguf`, role: 'shard', bytes: 1 })), /1 to 64 files/],
    ['path with a backslash', ['files'], [{ path: 'q4\\a.gguf', role: 'model', bytes: 1 }], /forward slashes/],
    ['path with ..', ['files'], [{ path: 'q4/../a.gguf', role: 'model', bytes: 1 }], /"\.\."/],
    ['path with a leading slash', ['files'], [{ path: '/a.gguf', role: 'model', bytes: 1 }], /relative/],
    ['path with a drive', ['files'], [{ path: 'C:/a.gguf', role: 'model', bytes: 1 }], /relative/],
    ['folder climbing out', ['files'], [{ path: 'a.gguf', role: 'vae', bytes: 1, folder: '../vae' }], /"\.\."/],
    ['folder nested', ['files'], [{ path: 'a.safetensors', role: 'vae', bytes: 1, folder: 'models/vae' }], null],
    ['bytes zero', ['files'], [{ path: 'a.gguf', role: 'model', bytes: 0 }], /bytes must be a whole number/],
    ['bytes fractional', ['files'], [{ path: 'a.gguf', role: 'model', bytes: 1.5 }], /bytes must be a whole number/],
    ['bytes beyond a safe integer', ['files'], [{ path: 'a.gguf', role: 'model', bytes: 2 ** 53 }], /bytes must be a whole number/],
    ['sha256 short', ['files'], [{ path: 'a.gguf', role: 'model', bytes: 1, sha256: 'abc' }], /64 hexadecimal/],
    ['role unknown', ['files'], [{ path: 'a.gguf', role: 'weights', bytes: 1 }], /role must be one of/],
    ['a file twice', ['files'], [{ path: 'a.gguf', role: 'model', bytes: 1 }, { path: 'a.gguf', role: 'shard', bytes: 1 }], /twice/],
    ['kind unknown', ['kind'], 'music', /kind must be one of/],
    ['gated not a boolean', ['gated'], 'yes', /true or false/],
  ];
  for (const [what, path, value, refused] of modelCases) {
    it(`model: ${what}`, () => {
      const r = one('models', merge(MODEL, path, value));
      if (refused) { expect(r.catalog.models).toEqual([]); expect(r.problems.join('\n')).toMatch(refused); } else expect(r.problems).toEqual([]);
    });
  }

  // cockpit plan C6: a model whose files are on this PC already
  const LOCAL = { id: 'mine-27b', name: 'My 27B', kind: 'text', source: { kind: 'local', from: 'GGUF files already on this PC' }, files: [{ path: 'Mine-27B-Q6_K.gguf', role: 'model', bytes: 23 * GIB }, { path: 'mmproj-Mine-F16.gguf', role: 'projector', bytes: GIB, sha256: SHA }] };
  const localCases: Array<[string, string[], unknown, RegExp | null]> = [
    ['no files (kept where the app does not look)', ['files'], [], null],
    ['no from', ['source', 'from'], undefined, null],
    ['from with a line break', ['source', 'from'], 'a\nb', /control character/],
    ['from too long', ['source', 'from'], 'f'.repeat(201), /longer than 200/],
    ['a file in a folder', ['files'], [{ path: 'q6/a.gguf', role: 'model', bytes: 1 }], /bare file name/],
    ['a file with a drive', ['files'], [{ path: 'F:\\a.gguf', role: 'model', bytes: 1 }], /bare file name/],
    ['a file with a sub-folder for the engine', ['files'], [{ path: 'a.gguf', role: 'vae', bytes: 1, folder: 'vae' }], /only for a model fetched from Hugging Face/],
    ['65 files', ['files'], Array.from({ length: 65 }, (_, i) => ({ path: `f${i}.gguf`, role: 'shard', bytes: 1 })), /0 to 64 files/],
    ['a repository is not kept', ['source', 'repo'], 'someone/x', null],
  ];
  for (const [what, path, value, refused] of localCases) {
    it(`local model: ${what}`, () => {
      const r = one('models', merge(LOCAL, path, value));
      if (refused) { expect(r.catalog.models).toEqual([]); expect(r.problems.join('\n')).toMatch(refused); } else { expect(r.problems).toEqual([]); expect(r.catalog.models[0]!.source).not.toHaveProperty('repo'); }
    });
  }
  it('local model: rebuilt with its source and bare file names; a Hugging Face model still needs a file', () => {
    expect(one('models', LOCAL).catalog.models[0]).toEqual({ ...LOCAL, files: [LOCAL.files[0], { ...LOCAL.files[1], sha256: SHA }] });
    expect(one('models', { ...MODEL, files: [] }).problems.join('\n')).toMatch(/1 to 64 files/);
  });
  it('local model: never fetchable, whatever its files carry', () => {
    const m = one('models', merge(LOCAL, ['files'], [{ path: 'a.gguf', role: 'model', bytes: 1, sha256: SHA }])).catalog.models[0]!;
    expect(catalogSet(m)).toEqual({ files: [], problem: 'This model\'s files are already on this PC; nothing is fetched.' });
    expect(catalogSet(m, ['model', 'projector'])).toEqual({ files: [], problem: LOCAL_MODEL_NOT_FETCHED });
    expect(catalogSet(one('models', MODEL).catalog.models[0]!).problem).toBeUndefined();
  });

  // cockpit plan C6: figures as a report recorded them
  it('measured: a speed row with one figure, with both, with none; where the figures come from', () => {
    const rows = [{ promptTokens: 57, decodeTokPerSec: 92.3 }, { promptTokens: 119988, prefillTokPerSec: 1472.1 }, { promptTokens: 120000, prefillTokPerSec: 2041, decodeTokPerSec: 63.8 }];
    const r = one('profiles', merge(merge(PROFILE, ['measured', 'speeds'], rows), ['measured', 'source'], 'installation-validation.md, 2026-10-27'));
    expect(r.problems).toEqual([]);
    expect(measuredRuns(r.catalog.profiles[0]!)[0]!.speeds).toEqual(rows);
    expect(measuredRuns(r.catalog.profiles[0]!)[0]!.speeds![0]).not.toHaveProperty('prefillTokPerSec');
    expect(measuredRuns(r.catalog.profiles[0]!)[0]!.source).toBe('installation-validation.md, 2026-10-27');
    expect(one('profiles', merge(PROFILE, ['measured', 'speeds'], [{ promptTokens: 512 }])).problems.join('\n')).toMatch(/measured\.speeds\[0\] needs prefillTokPerSec, decodeTokPerSec or both/);
    expect(one('profiles', merge(PROFILE, ['measured', 'source'], 's'.repeat(301))).problems.join('\n')).toMatch(/measured\.source is longer than 300/);
    expect(one('profiles', merge(PROFILE, ['measured', 'source'], 'a\tb')).problems.join('\n')).toMatch(/control character/);
    expect(one('profiles', PROFILE).catalog.profiles[0]!.measured).not.toHaveProperty('source');
  });

  const profileCases: Array<[string, string[], unknown, RegExp | null]> = [
    ['window zero', ['settings', 'contextTokens'], 0, /contextTokens must be a whole number from 1/],
    ['layers zero (all on the processor)', ['settings', 'gpuLayers'], 0, null],
    ['layers negative', ['settings', 'gpuLayers'], -1, /gpuLayers/],
    ['KV type unknown', ['settings', 'kvCacheType'], 'q3_k', /kvCacheType must be one of/],
    ['flash attention unknown', ['settings', 'flashAttention'], 'yes', /flashAttention must be one of/],
    ['batch too big', ['settings', 'batch'], 2_000_000, /batch must be/],
    ['draft tokens with no method', ['settings', 'speculative'], { method: 'none', draftTokens: 3 }, /method other than none/],
    ['speculative method unknown', ['settings', 'speculative'], { method: 'eagle' }, /method must be one of/],
    ['extra argument with a shell character', ['settings', 'extraArgs'], ['a|b'], /shell/],
    ['settings missing', ['settings'], undefined, /settings must be an object/],
    ['measured date not a date', ['measured', 'at'], 'last week', /date such as/],
    ['measured date impossible', ['measured', 'at'], '2026-13-45', /date such as/],
    ['measured date and time', ['measured', 'at'], '2026-11-21T10:30:00Z', null],
    ['measured speed negative', ['measured', 'speeds'], [{ promptTokens: 512, prefillTokPerSec: -1, decodeTokPerSec: 3 }], /prefillTokPerSec/],
    ['engine id malformed', ['engine'], 'Not An Id', /engine must be/],
    // a run that went over its card (2026-11-22): true or false, and a spill names the card it went over
    ['spilled not true or false', ['measured', 'spilled'], 'yes', /measured\.spilled must be true or false/],
    ['spilled with no card', ['measured', 'spilled'], true, /measured\.spilled needs measured\.card: the card it went over, by its PCI ids/],
    ['not spilled, with no card', ['measured', 'spilled'], false, null],
  ];
  for (const [what, path, value, refused] of profileCases) {
    it(`profile: ${what}`, () => {
      const r = one('profiles', merge(PROFILE, path, value));
      if (refused) { expect(r.catalog.profiles).toEqual([]); expect(r.problems.join('\n')).toMatch(refused); } else expect(r.problems).toEqual([]);
    });
  }

  it('a shipped profile with neither a measured run nor a reported one is left out; one with either ships; a user\'s own is kept', () => {
    const bare = merge(PROFILE, ['measured'], undefined);
    expect(one('profiles', bare, 'shipped')).toEqual({ catalog: { engines: [], models: [], profiles: [] }, problems: ['profile "qwen-small-vulkan": ships only when measured or estimated: a shipped profile needs a measured run or a reported run from a published benchmark. It is left out.'] });
    const mine = one('profiles', bare, 'user');
    expect(mine.problems).toEqual([]);
    expect(mine.catalog.profiles[0]).not.toHaveProperty('measured');
    expect(one('profiles', PROFILE, 'shipped').problems).toEqual([]);
    // reported only (starter models, 2026-11-22)
    const estimated = one('profiles', { ...bare, reported: REPORTED }, 'shipped');
    expect(estimated.problems).toEqual([]);
    expect(estimated.catalog.profiles[0]).not.toHaveProperty('measured');
    expect(reportedRuns(estimated.catalog.profiles[0]!)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------- starter models (2026-11-22)

const REPORTED = { source: 'Example benchmark', url: 'https://bench.example/runs/42', hardware: 'One Radeon AI PRO R9700, Linux', at: '2026-10-01', build: 'llama.cpp b6000, Vulkan', method: 'llama-bench, three runs averaged', servedWindow: 32768, speeds: [{ promptTokens: 512, prefillTokPerSec: 3000, decodeTokPerSec: 120 }], notes: ['Their own note.'], card: { vendor: 'amd' as const, deviceId: '7551' } };

describe('Catalog: runs of two kinds', () => {
  it('measured: one run stays one, a list of 1 to 8 stays a list, and each reads through measuredRuns', () => {
    const single = one('profiles', PROFILE).catalog.profiles[0]!;
    expect(single.measured).toEqual(MEASURED);
    expect(measuredRuns(single)).toEqual([MEASURED]);
    const two = [MEASURED, { ...MEASURED, on: 'one GeForce RTX 4080 SUPER', card: { vendor: 'nvidia', deviceId: '2702' } }];
    const r = one('profiles', { ...PROFILE, measured: two });
    expect(r.problems).toEqual([]);
    expect(measuredRuns(r.catalog.profiles[0]!)).toEqual(two);
    expect(one('profiles', { ...PROFILE, measured: [] }).problems.join('\n')).toMatch(/measured must be one run or a list of 1 to 8/);
    expect(one('profiles', { ...PROFILE, measured: Array.from({ length: 9 }, () => MEASURED) }).problems.join('\n')).toMatch(/1 to 8/);
    // each run in a list is named by its place
    expect(one('profiles', { ...PROFILE, measured: [MEASURED, { ...MEASURED, at: 'soon' }] }).problems.join('\n')).toMatch(/measured\[1\]\.at must be a date/);
    expect(one('profiles', { ...PROFILE, measured: { ...MEASURED, card: { vendor: 'amd', deviceId: '75510' } } }).problems.join('\n')).toMatch(/measured\.card\.deviceId must be a PCI device id/);
    expect(one('profiles', { ...PROFILE, measured: { ...MEASURED, card: { vendor: 'apple', deviceId: '7551' } } }).problems.join('\n')).toMatch(/measured\.card\.vendor must be one of/);
    // a user's own profile may have none at all
    expect(measuredRuns(one('profiles', merge(PROFILE, ['measured'], undefined)).catalog.profiles[0]!)).toEqual([]);
  });

  it('reported: accepted with every field, one or a list; refused without an address, with one not https, or without a speed row', () => {
    const ok = one('profiles', { ...PROFILE, reported: REPORTED });
    expect(ok.problems).toEqual([]);
    expect(ok.catalog.profiles[0]!.reported).toEqual(REPORTED);
    const list = one('profiles', { ...PROFILE, reported: [REPORTED, { ...REPORTED, source: 'Another', build: undefined, method: undefined, notes: undefined, card: undefined, servedWindow: undefined }] });
    expect(list.problems).toEqual([]);
    expect(reportedRuns(list.catalog.profiles[0]!).map((r) => r.source)).toEqual(['Example benchmark', 'Another']);
    const refused = (over: object) => { const r = one('profiles', { ...PROFILE, reported: { ...REPORTED, ...over } }); expect(r.catalog.profiles).toEqual([]); return r.problems.join('\n'); };
    expect(refused({ url: undefined })).toMatch(/reported\.url is missing: an estimate nobody can check is not shipped or shown/);
    expect(refused({ url: 'http://bench.example/x' })).toMatch(/reported\.url must be an https:\/\/ address/);
    expect(refused({ url: 'https://me:secret@bench.example/x' })).toMatch(/reported\.url must not hold a user name or password/);
    expect(refused({ speeds: undefined })).toMatch(/reported\.speeds must be a list of 1 to 20: an estimate nobody can check is not shipped or shown without a figure/);
    expect(refused({ speeds: [] })).toMatch(/reported\.speeds must be a list of 1 to 20/);
    expect(refused({ speeds: [{ promptTokens: 512 }] })).toMatch(/reported\.speeds\[0\] needs prefillTokPerSec, decodeTokPerSec or both/);
    expect(refused({ source: 's'.repeat(121) })).toMatch(/reported\.source is longer than 120/);
    expect(refused({ hardware: undefined })).toMatch(/reported\.hardware must be some text/);
    expect(refused({ at: 'last spring' })).toMatch(/reported\.at must be a date/);
    expect(refused({ method: 'm'.repeat(301) })).toMatch(/reported\.method is longer than 300/);
  });

  it('a spilled run on its card is kept as given, and heldRuns leaves it out', () => {
    const run = { ...MEASURED, card: { vendor: 'nvidia', deviceId: '2702' }, spilled: true };
    const p = one('profiles', { ...PROFILE, measured: [MEASURED, run] }).catalog.profiles[0]!;
    expect(measuredRuns(p).map((r) => r.spilled)).toEqual([undefined, true]);
    expect(heldRuns(p)).toEqual([measuredRuns(p)[0]]);
  });

  it('profileRuns: every run tagged with its kind, measured first', () => {
    const p = one('profiles', { ...PROFILE, reported: REPORTED }).catalog.profiles[0]!;
    expect(profileRuns(p).map((r) => [r.kind, 'on' in r.run ? r.run.on : r.run.source])).toEqual([['measured', 'one Radeon AI PRO R9700'], ['reported', 'Example benchmark']]);
    expect(profileRuns({})).toEqual([]);
  });

  it('a model\'s defaultRoles: set roles only, once each; the new alternate role is a file role', () => {
    expect(one('models', { ...MODEL, defaultRoles: ['model', 'projector'] }).catalog.models[0]!.defaultRoles).toEqual(['model', 'projector']);
    expect(one('models', { ...MODEL, defaultRoles: ['tokenizer'] }).problems.join('\n')).toMatch(/defaultRoles\[0\] must be one of: model, shard, mtp-head, projector, draft, alternate/);
    expect(one('models', { ...MODEL, defaultRoles: ['model', 'model'] }).problems.join('\n')).toMatch(/names a role twice/);
    expect(one('models', { ...MODEL, defaultRoles: [] }).problems.join('\n')).toMatch(/1 to 10 roles/);
    expect(one('models', { ...MODEL, files: [...MODEL.files, { path: 'plain.gguf', role: 'alternate', bytes: 1, sha256: SHA }] }).problems).toEqual([]);
  });
});

describe('Catalog: the run to headline for this PC (bestRunFor)', () => {
  const card = (name: string, vendor: GpuFact['vendor'], deviceId: string, totalGiB: number, integrated = false): GpuFact => ({ id: name, name, vendor, vendorId: null, deviceId, driver: null, integrated: { value: integrated, source: 'name' },
    dedicatedTotalBytes: { value: totalGiB * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } });
  const R9700 = card('AMD Radeon AI PRO R9700', 'amd', '7551', 31.7), RTX = card('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', '2702', 16), OTHER_AMD = card('AMD Radeon RX 7600', 'amd', '7480', 8), ARC = card('Intel Arc A770', 'intel', '56a0', 16);
  const IGPU = card('AMD Radeon(TM) Graphics', 'amd', '7551', 2, true);
  const pc = (...gpus: GpuFact[]) => ({ gpus });
  const ON_R9700 = { on: 'R9700 words', at: '2026-11-22', by: 'x', build: 'b', card: { vendor: 'amd' as const, deviceId: '7551' }, speeds: [{ promptTokens: 1617, decodeTokPerSec: 142.6 }, { promptTokens: 9558, prefillTokPerSec: 6464, decodeTokPerSec: 141.1 }] };
  const ON_4080 = { ...ON_R9700, on: '4080 words', card: { vendor: 'nvidia' as const, deviceId: '2702' }, speeds: [{ promptTokens: 9558, decodeTokPerSec: 146.5 }] };
  const NO_CARD = { ...ON_R9700, on: 'A card named only in words: Radeon AI PRO R9700', card: undefined };
  const both: Pick<CatalogProfile, 'measured' | 'reported'> = { measured: [ON_4080, ON_R9700] };

  it('a run on a card this PC has: matched by its ids; of two, the one on the roomier card', () => {
    expect(bestRunFor(both, pc(R9700, RTX))).toMatchObject({ kind: 'measured', match: 'this-card', phrase: 'measured on this card', run: { on: 'R9700 words' } });
    expect(bestRunFor(both, pc(RTX))).toMatchObject({ match: 'this-card', run: { on: '4080 words' } });
    // the words naming the card are not enough: a run with no card ids is never "this card"
    expect(bestRunFor({ measured: NO_CARD }, pc(R9700))).toMatchObject({ match: 'other-card', phrase: 'measured on another card' });
    // integrated graphics never count, even with the same ids
    expect(bestRunFor({ measured: ON_R9700 }, pc(IGPU))).toMatchObject({ match: 'other-card' });
  });

  it('a run that spilled over its card is never the headline, even on that very card; with nothing else it gives none', () => {
    const over = { ...ON_4080, spilled: true, speeds: [{ promptTokens: 9558, decodeTokPerSec: 53.9 }] };
    expect(bestRunFor({ measured: [ON_R9700, over] }, pc(RTX))).toMatchObject({ match: 'other-card', run: { on: 'R9700 words' } });
    expect(bestRunFor({ measured: [ON_R9700, over] }, pc(R9700, RTX))).toMatchObject({ match: 'this-card', run: { on: 'R9700 words' } });
    expect(bestRunFor({ measured: over }, pc(RTX))).toBeNull();
    expect(bestRunFor({ measured: over, reported: REPORTED }, pc(RTX))).toMatchObject({ kind: 'reported' });
  });

  it('another card of the same maker, then another maker', () => {
    expect(bestRunFor(both, pc(OTHER_AMD))).toMatchObject({ match: 'same-maker', phrase: 'measured on another card', run: { on: 'R9700 words' } });
    expect(bestRunFor(both, pc(ARC))).toMatchObject({ match: 'other-card', phrase: 'measured on another card', run: { on: '4080 words' } });
  });

  it('reported only: an estimate, named by its source; a measured run always wins over it', () => {
    expect(bestRunFor({ reported: REPORTED }, pc(RTX))).toMatchObject({ kind: 'reported', match: 'reported', phrase: 'estimated from Example benchmark' });
    expect(bestRunFor({ reported: [{ ...REPORTED, source: 'Elsewhere', card: undefined }, REPORTED] }, pc(R9700))).toMatchObject({ phrase: 'estimated from Example benchmark' });
    expect(bestRunFor({ measured: NO_CARD, reported: REPORTED }, pc(R9700))).toMatchObject({ kind: 'measured' });
  });

  it('no hardware reading: the first measured run, said without "this card"; else the first estimate; nothing with no run', () => {
    expect(bestRunFor(both, null)).toMatchObject({ match: 'unread', phrase: 'measured', run: { on: '4080 words' } });
    expect(bestRunFor({ reported: REPORTED }, undefined)).toMatchObject({ phrase: 'estimated from Example benchmark' });
    expect(bestRunFor({}, pc(R9700))).toBeNull();
    expect(bestRunFor({}, null)).toBeNull();
  });

  it('runs at several windows on one card: the one at the window used, else the nearest above, else the nearest below; the figure says its window', () => {
    const at = (servedWindow: number, decodeTokPerSec: number) => ({ ...ON_R9700, servedWindow, speeds: [{ promptTokens: 9558, decodeTokPerSec }] });
    const many: Pick<CatalogProfile, 'measured' | 'reported'> = { measured: [at(32768, 118), at(262144, 96), at(131072, 104)] };
    expect(bestRunFor(many, pc(R9700), 131072)).toMatchObject({ match: 'this-card', window: 131072, run: { servedWindow: 131072 } });
    expect(bestRunFor(many, pc(R9700), 65536)).toMatchObject({ window: 131072 });
    expect(bestRunFor(many, pc(R9700), 524288)).toMatchObject({ window: 262144 });
    // with no window given, the first run of the roomiest card, as before
    expect(bestRunFor(many, pc(R9700))).toMatchObject({ window: 32768 });
    // a run with no servedWindow takes its profile's window
    expect(bestRunFor({ measured: ON_R9700, settings: { contextTokens: 8192 } }, pc(R9700))).toMatchObject({ window: 8192 });
    // the card still comes first: a run on this card at another window beats one on another card at the window used
    expect(bestRunFor({ measured: [{ ...ON_4080, servedWindow: 131072 }, at(32768, 118)] }, pc(R9700, RTX), 131072)).toMatchObject({ window: 32768, run: { on: 'R9700 words' } });
    expect(figureWords(bestRunFor(many, pc(R9700), 131072), 131072)).toEqual({ figure: 'about 104 tokens a second at a 131,072 window', phrase: 'measured on this card' });
    expect(figureWords(bestRunFor(many, pc(R9700), 65536), 65536)).toEqual({ figure: 'about 104 tokens a second at a 131,072 window', phrase: 'measured on this card', note: 'Measured at 131,072, longer than the 65,536 it will use: none was measured at 65,536.' });
    expect(figureWords(bestRunFor({ measured: at(32768, 118) }, pc(R9700), 262144), 262144).note).toBe('Measured at 32,768, shorter than the 262,144 it will use: none was measured at 262,144.');
    expect(figureWords(bestRunFor({ reported: REPORTED }, pc(R9700), 65536), 65536)).toEqual({ figure: 'about 120 tokens a second at a 32,768 window', phrase: 'estimated from Example benchmark', note: 'Estimated at 32,768, shorter than the 65,536 it will use: none was reported at 65,536.' });
    expect(figureWords(null)).toEqual({ phrase: 'no figures yet' });
    expect(figureWords(bestRunFor({ measured: at(8192, 176.2) }, pc(R9700)))).toEqual({ figure: 'about 176 tokens a second at an 8,192 window', phrase: 'measured on this card' });
    expect([8192, 11000, 18432, 80000, 32768, 110000, 131072].map((n) => articleFor(n))).toEqual(['an', 'an', 'an', 'an', 'a', 'a', 'a']);
  });

  it('runHeadline: the decode figure at the longest prompt, else the prefill there, rounded for reading only', () => {
    expect(runHeadline(ON_R9700)).toEqual({ tokPerSec: 141.1, what: 'decode', text: 'about 141 tokens a second' });
    expect(runHeadline({ speeds: [{ promptTokens: 120000, prefillTokPerSec: 2041 }, { promptTokens: 57, decodeTokPerSec: 92.3 }] })).toMatchObject({ tokPerSec: 92.3, text: 'about 92 tokens a second' });
    expect(runHeadline({ speeds: [{ promptTokens: 9000, prefillTokPerSec: 1472.1 }] })).toMatchObject({ what: 'prefill', text: 'reads prompts at about 1,472 tokens a second' });
    expect(runHeadline({})).toBeUndefined();
  });
});

describe('Catalog: linking', () => {
  const file = (over: Partial<Catalog>): Catalog => ({ engines: [], models: [], profiles: [], ...over });
  const valid = (raw: object) => validateCatalogFile({ version: 1, ...raw }, 'user').catalog;
  const engine = valid({ engines: [ENGINE] }).engines[0]!, model = valid({ models: [MODEL] }).models[0]!, profile = valid({ profiles: [PROFILE] }).profiles[0]!;

  it('merges the parts, each entry with where it came from', () => {
    const r = linkCatalog([{ origin: 'shipped', source: 'shipped', catalog: file({ engines: [engine] }) }, { origin: 'user', source: 'mine.json', catalog: file({ models: [model], profiles: [profile] }) }]);
    expect(r.problems).toEqual([]);
    expect(r.catalog.engines.map((e) => [e.id, e.origin, e.from])).toEqual([['llama-x', 'shipped', 'shipped']]);
    expect(r.catalog.profiles.map((p) => [p.id, p.origin, p.from])).toEqual([['qwen-small-vulkan', 'user', 'mine.json']]);
  });

  it('shipped wins a duplicate id, whatever the order, and a later duplicate in the user\'s files is left out', () => {
    const mine: CatalogEngine = { ...engine, name: 'Mine' };
    const r = linkCatalog([{ origin: 'user', source: 'a.json', catalog: file({ engines: [mine] }) }, { origin: 'shipped', source: 'shipped', catalog: file({ engines: [engine] }) }, { origin: 'user', source: 'b.json', catalog: file({ engines: [mine] }) }]);
    expect(r.catalog.engines.map((e) => [e.name, e.origin])).toEqual([['llama.cpp x', 'shipped']]);
    expect(r.problems).toEqual(['engine "llama-x" in a.json: the id is already used in the shipped catalog, so this one is left out.', 'engine "llama-x" in b.json: the id is already used in the shipped catalog, so this one is left out.']);
    // two of the user's own: the first by order wins
    const two = linkCatalog([{ origin: 'user', source: 'a.json', catalog: file({ models: [model] }) }, { origin: 'user', source: 'b.json', catalog: file({ models: [model] }) }]);
    expect(two.problems).toEqual(['model "qwen-small" in b.json: the id is already used in a.json, so this one is left out.']);
  });

  it('a profile whose engine or model does not resolve is left out', () => {
    const r = linkCatalog([{ origin: 'user', source: 'p.json', catalog: file({ engines: [engine], profiles: [profile, { ...profile, id: 'no-model', model: 'nothing' }, { ...profile, id: 'no-engine', engine: 'nothing' }] }) }]);
    expect(r.catalog.profiles).toEqual([]);
    expect(r.problems).toEqual(['profile "qwen-small-vulkan" in p.json: there is no model "qwen-small", so it is left out.', 'profile "no-model" in p.json: there is no model "nothing", so it is left out.', 'profile "no-engine" in p.json: there is no engine "nothing", so it is left out.']);
  });

  it('a profile\'s extra arguments go through its engine\'s own rules once it resolves', () => {
    const ollama: CatalogEngine = { ...engine, id: 'ollama', kind: 'ollama' };
    const r = linkCatalog([{ origin: 'user', source: 'p.json', catalog: file({ engines: [engine, ollama], models: [model], profiles: [{ ...profile, id: 'owns-port', settings: { extraArgs: ['--port', '80'] } }, { ...profile, id: 'downloads', settings: { extraArgs: ['-hf', 'x/y'] } }, { ...profile, id: 'on-ollama', engine: 'ollama' }, { ...profile, id: 'fine' }] }) }]);
    expect(r.catalog.profiles.map((p) => p.id)).toEqual(['fine']);
    expect(r.problems).toEqual([
      expect.stringMatching(/^profile "owns-port" in p\.json: settings\.extraArgs: "--port" is set from the profile's own fields/),
      expect.stringMatching(/^profile "downloads" in p\.json: settings\.extraArgs: "-hf" makes llama\.cpp download a model/),
      expect.stringMatching(/^profile "on-ollama" in p\.json: settings\.extraArgs: Ollama's server takes its settings/),
    ]);
  });
});

describe('Catalog: matched against the hardware', () => {
  const card = (over: Partial<GpuFact> & { totalGiB: number | null }): GpuFact => ({ id: over.id ?? 'x', name: over.name ?? 'A card', vendor: over.vendor ?? 'amd', vendorId: null, deviceId: over.deviceId ?? null, driver: null, integrated: over.integrated ?? { value: false, source: 'name' },
    dedicatedTotalBytes: over.totalGiB === null ? { value: null, source: 'none' } : { value: over.totalGiB * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: null, source: 'none' }, dedicatedFreeBytes: { value: null, source: 'none' } });
  const R9700 = card({ id: 'r', name: 'AMD Radeon AI PRO R9700', vendor: 'amd', deviceId: '7551', totalGiB: 31.7 });
  const RTX = card({ id: 'n', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', deviceId: '2702', totalGiB: 16 });
  const IGPU = card({ id: 'i', name: 'AMD Radeon(TM) Graphics', vendor: 'amd', deviceId: '13c0', totalGiB: 47.5, integrated: { value: true, source: 'vulkaninfo' } });
  const pc = (gpus: GpuFact[], ramGiB: number | null = 64): HardwareProfile => ({ at: '2026-11-21T10:00:00.000Z', tookMs: 1, platform: 'win32', gpus, left: [], memory: { totalBytes: ramGiB === null ? { value: null, source: 'none' } : { value: ramGiB * GIB, source: 'node-os' }, freeBytes: { value: null, source: 'none' } }, routes: [], sources: [], notes: [] });

  it('no reading: null, with what it needs', () => {
    expect(matchHardware({ vendor: 'amd', minVramGiB: 24 }, null)).toEqual({ applies: null, why: 'Needs an AMD card with at least 24 GiB; the hardware has not been read yet.' });
    expect(matchHardware(undefined, null)).toEqual({ applies: null, why: 'Needs no particular hardware; the hardware has not been read yet.' });
    expect(matchHardware(undefined, pc([]))).toEqual({ applies: true, why: 'Needs no particular hardware.' });
  });

  it('an AMD card with 32 GiB', () => {
    expect(matchHardware({ vendor: 'amd', minVramGiB: 24 }, pc([R9700, RTX]))).toEqual({ applies: true, why: 'Needs an AMD card with at least 24 GiB; this PC has one with 31.7 GiB.' });
    expect(matchHardware({ vendor: 'amd', deviceIds: ['7551'] }, pc([R9700]))).toEqual({ applies: true, why: 'Needs an AMD card (device 7551); this PC has one with 31.7 GiB.' });
    expect(matchHardware({ vendor: 'amd', deviceIds: ['7550'] }, pc([R9700]))).toEqual({ applies: false, why: 'Needs an AMD card (device 7550); this PC has no AMD card of that model.' });
    expect(matchHardware({ vendor: 'amd', minVramGiB: 48 }, pc([R9700]))).toEqual({ applies: false, why: 'Needs an AMD card with at least 48 GiB; this PC has none with that much (its card has 31.7 GiB).' });
  });

  it('an NVIDIA card with 16 GiB', () => {
    expect(matchHardware({ vendor: 'nvidia' }, pc([RTX]))).toEqual({ applies: true, why: 'Needs an NVIDIA card; this PC has one with 16.0 GiB.' });
    expect(matchHardware({ vendor: 'nvidia', minVramGiB: 24 }, pc([RTX])).applies).toBe(false);
    expect(matchHardware({ vendor: 'nvidia' }, pc([R9700]))).toEqual({ applies: false, why: 'Needs an NVIDIA card; this PC has no NVIDIA card.' });
  });

  it('two cards needed with one present', () => {
    expect(matchHardware({ vendor: 'amd', deviceIds: ['7551'], cards: 2 }, pc([R9700, RTX]))).toEqual({ applies: false, why: 'Needs two AMD cards (device 7551); this PC has one.' });
    expect(matchHardware({ minVramGiB: 12, cards: 2 }, pc([R9700, RTX]))).toEqual({ applies: true, why: 'Needs two graphics cards with at least 12 GiB each; this PC has two with 31.7 GiB and 16.0 GiB.' });
  });

  it('integrated graphics never count, however much memory they report', () => {
    expect(matchHardware({ vendor: 'amd', minVramGiB: 40 }, pc([IGPU]))).toEqual({ applies: false, why: 'Needs an AMD card with at least 40 GiB; this PC has no AMD card.' });
    expect(matchHardware({ vendor: 'amd' }, pc([IGPU, R9700]))).toEqual({ applies: true, why: 'Needs an AMD card; this PC has one with 31.7 GiB.' });
  });

  it('a RAM floor, and figures that could not be read', () => {
    expect(matchHardware({ minRamGiB: 32 }, pc([], 64))).toEqual({ applies: true, why: 'Needs at least 32 GiB of system RAM; this PC has 64.0 GiB of system RAM.' });
    expect(matchHardware({ minRamGiB: 96 }, pc([], 64)).applies).toBe(false);
    expect(matchHardware({ minRamGiB: 32 }, pc([], null))).toEqual({ applies: null, why: 'Needs at least 32 GiB of system RAM; this PC\'s system RAM could not be read.' });
    expect(matchHardware({ vendor: 'amd', minRamGiB: 32 }, pc([R9700], 64))).toEqual({ applies: true, why: 'Needs an AMD card and at least 32 GiB of system RAM; this PC has one with 31.7 GiB and 64.0 GiB of system RAM.' });
    expect(matchHardware({ vendor: 'amd', minVramGiB: 24 }, pc([card({ vendor: 'amd', totalGiB: null })]))).toEqual({ applies: null, why: 'Needs an AMD card with at least 24 GiB; this PC has one such card, and the memory of one could not be read.' });
  });

  it('judgeCatalog: a profile its engine rules out is ruled out with the engine\'s reason; otherwise its own', () => {
    const cuda: CatalogEngine = { ...validateCatalogFile({ version: 1, engines: [ENGINE] }, 'user').catalog.engines[0]!, id: 'cuda', hardware: { vendor: 'nvidia' } };
    const view = { engines: [{ ...cuda, origin: 'shipped' as const, from: 'shipped' }], models: [], profiles: [
      { id: 'p1', name: 'P1', engine: 'cuda', model: 'm', settings: {}, origin: 'user' as const, from: 'a.json' },
      { id: 'p2', name: 'P2', engine: 'cuda', model: 'm', settings: {}, hardware: { minVramGiB: 12 }, origin: 'user' as const, from: 'a.json' },
    ] };
    const amdOnly = judgeCatalog(view, pc([R9700]));
    expect(amdOnly.engines[0]!.verdict.applies).toBe(false);
    expect(amdOnly.profiles.map((p) => p.verdict.why)).toEqual(['Needs an NVIDIA card; this PC has no NVIDIA card.', 'Needs an NVIDIA card; this PC has no NVIDIA card.']);
    const both = judgeCatalog(view, pc([R9700, RTX]));
    expect(both.profiles.map((p) => p.verdict)).toEqual([{ applies: true, why: 'Needs an NVIDIA card; this PC has one with 16.0 GiB.' }, { applies: true, why: 'Needs a graphics card with at least 12 GiB; this PC has two with 31.7 GiB and 16.0 GiB.' }]);
    expect(judgeCatalog(view, null).profiles.every((p) => p.verdict.applies === null)).toBe(true);
  });
});
