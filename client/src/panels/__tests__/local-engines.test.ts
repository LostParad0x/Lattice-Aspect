import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { EngineInstall, EngineRowView, EnginesReport, InstallView } from '@shared/local-engines';
import { EnginesView, InstallProgress, rowWhat } from '../LocalEngines';

/**
 * Local models › Engines (cockpit plan C4, 2026-11-22): the folder, the rows in each state, and what moved here
 * from the Catalog block (each engine's words, its verdict, its notes, the catalog's problems and the folder for the
 * owner's own files). Rendered from reports written here; nothing is fetched.
 */

const MIB = 1024 ** 2, GIB = 1024 ** 3;
const AT = new Date(Date.now() - 90_000).toISOString();
const base = { origin: 'shipped' as const, from: 'shipped', kind: 'llama-cpp' as const, homepage: 'https://github.com/ggml-org/llama.cpp', licence: 'MIT', installs: [] as EngineInstall[] };
const VULKAN: EngineRowView = { ...base, id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', notes: ['Runs AMD, NVIDIA and Intel cards.'], verdict: { applies: true, why: 'Needs no particular hardware.' }, route: 'vulkan', source: 'github-release', repo: 'ggml-org/llama.cpp', installable: { ok: true } };
const CUDA: EngineRowView = { ...VULKAN, id: 'llama-cpp-cuda', name: 'llama.cpp server (CUDA)', notes: undefined, verdict: { applies: false, why: 'Needs an NVIDIA card; this PC has no NVIDIA card.' }, route: 'cuda' };
const ROCM: EngineRowView = { ...VULKAN, id: 'llama-cpp-rocm', name: 'llama.cpp server (ROCm)', notes: undefined, route: 'rocm', hipblas: { found: false, text: 'Needs the AMD HIP SDK: hipblas.dll was not found on this PC.' } };
const WINGET: EngineRowView = { ...VULKAN, id: 'llama-cpp-winget', name: 'llama.cpp server (winget)', notes: undefined, source: 'winget', repo: undefined, packageId: 'ggml.llamacpp', installable: { ok: false, why: 'Installed with winget, by hand: Lattice Aspect does not run winget.' }, winget: { install: 'winget install ggml.llamacpp', upgrade: 'winget upgrade ggml.llamacpp' } };
const OLLAMA: EngineRowView = { ...base, id: 'ollama', name: 'Ollama', kind: 'ollama', homepage: 'https://ollama.com/download/windows', verdict: { applies: true, why: 'Needs no particular hardware.' }, route: 'own', source: 'installer-page', installable: { ok: false, why: 'Installed by its own installer: Lattice Aspect opens its page and never downloads or bundles it.' }, installerPage: 'https://ollama.com/download/windows',
  detected: { kind: 'ollama', label: 'Ollama', installed: true, where: ['C:\\Users\\u\\AppData\\Local\\Programs\\Ollama\\ollama.exe'], running: false, installerPage: 'https://ollama.com/download/windows' } };
const COMFY: EngineRowView = { ...base, id: 'comfyui-portable-amd', name: 'ComfyUI portable (AMD)', kind: 'comfyui', licence: 'GPL-3.0', homepage: 'https://github.com/Comfy-Org/ComfyUI', verdict: { applies: true, why: 'Needs an AMD card; this PC has one with 31.7 GiB.' }, route: 'rocm', source: 'github-release', repo: 'Comfy-Org/ComfyUI', installable: { ok: false, why: 'Not installable here yet: its release file ComfyUI_windows_portable_amd.7z is not a .zip, and Lattice Aspect unpacks only .zip archives so far.' } };
const BOX: EngineRowView = { ...base, id: 'llama-cpp-rocm-container', name: 'llama.cpp server (ROCm container)', homepage: 'https://github.com/someone/box', licence: undefined, verdict: { applies: null, why: 'Needs an AMD card (device 7551); the hardware has not been read yet.' }, source: 'container', gpu: 'amd-wsl-bridge', installable: { ok: false, why: 'Not installable here yet: container engines come in a later package.' }, checked: 'Listed the card as ROCm0. No model was loaded.' };
const FOLDER: EnginesReport['folder'] = { path: 'D:\\Engines', freeBytes: 500 * GIB, totalBytes: 1000 * GIB };
const INSTALL: EngineInstall = { engine: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', kind: 'llama-cpp', route: 'vulkan', tag: 'b7136', dir: 'D:\\Engines\\llama-cpp-vulkan\\b7136', binary: 'D:\\Engines\\llama-cpp-vulkan\\b7136\\llama-server.exe', files: 85, bytes: 90 * MIB, installedAt: AT, assets: [{ name: 'llama-b7136-bin-win-vulkan-x64.zip', sha256: 'a'.repeat(64) }] };

const report = (over: Partial<EnginesReport> = {}, engines: EngineRowView[] = [VULKAN, CUDA, ROCM, WINGET, OLLAMA, COMFY, BOX]): EnginesReport => ({
  folder: FOLDER, engines, detected: [{ kind: 'lm-studio', label: 'LM Studio', installed: false, where: [], running: false, installerPage: 'https://lmstudio.ai/download' }, { kind: 'strata', label: 'Strata', installed: null, where: [], running: false, installerPage: 'https://github.com/Niko1221/Strata/releases' }],
  install: null, catalogFolder: 'D:\\Data\\local-catalog', problems: [], hardwareAt: null, detectedAt: null, ...over,
});
const render = (r: EnginesReport, more: Partial<Parameters<typeof EnginesView>[0]> = {}) => renderToStaticMarkup(createElement(EnginesView, { report: r, ...more }));
/** One engine row: from its label to the next row (a row holds list items of its own, the install's steps). */
const row = (html: string, label: string) => { const at = html.indexOf(`aria-label="Engine ${label}"`); if (at < 0) return ''; const next = html.indexOf('<li class="pf-member lc-row"', at); return html.slice(at, next < 0 ? undefined : next); };

describe('Engines: each row as the Catalog drew it (moved here with its content)', () => {
  it('draws each engine with what it is, its licence, its verdict as a signal, where it came from and its notes', () => {
    const html = render(report());
    expect(row(html, 'llama.cpp server (Vulkan)')).toContain('<b>llama.cpp server (Vulkan)</b><span class="sw-badge">shipped</span><span class="lc-what">Native Vulkan build from GitHub releases (ggml-org/llama.cpp) · MIT</span>');
    expect(row(html, 'llama.cpp server (Vulkan)')).toContain('<p class="sy-ok tiny">Needs no particular hardware.</p>');
    expect(row(html, 'llama.cpp server (Vulkan)')).toContain('<p class="faint tiny">Runs AMD, NVIDIA and Intel cards.</p>');
    expect(row(html, 'llama.cpp server (CUDA)')).toContain('<p class="sy-warn tiny">Needs an NVIDIA card; this PC has no NVIDIA card.</p>');
    expect(row(html, 'llama.cpp server (ROCm container)')).toContain('Container, AMD bridge');
    expect(row(html, 'llama.cpp server (ROCm container)')).toContain('<p class="faint tiny">Needs an AMD card (device 7551); the hardware has not been read yet.</p>');
    expect(row(html, 'llama.cpp server (ROCm container)')).toContain('Checked: Listed the card as ROCm0. No model was loaded.');
    expect(rowWhat(WINGET)).toBe('Native Vulkan build from winget (ggml.llamacpp)');
    expect(rowWhat(OLLAMA)).toBe('Native build from its installer page');
    expect(html).toContain('The hardware has not been read yet, so no engine is matched against it.');
  });

  it('lists the catalog\'s problems and names the folder for the owner\'s own files; an empty list says what fills it', () => {
    const html = render(report({ problems: ['b-broken.json: it is not valid JSON, so nothing in it is used.'] }));
    expect(html).toContain('<p class="sy-warn tiny">b-broken.json: it is not valid JSON, so nothing in it is used.</p>');
    expect(html).toContain('Your own catalog files go in <code class="sy-path">D:\\Data\\local-catalog</code>');
    expect(render(report({}, []))).toContain('None. Engines come from the shipped catalog and from your own files.');
  });

  it('a read that failed, and one still under way', () => {
    expect(renderToStaticMarkup(createElement(EnginesView, { error: 'boom' }))).toContain('The engines could not be read: boom');
    expect(renderToStaticMarkup(createElement(EnginesView, {}))).toContain('Reading the engines…');
  });
});

describe('Engines: the folder', () => {
  it('first step: choose a folder; once chosen, where builds go and its free space', () => {
    const none = render(report({ folder: null }));
    expect(none).toContain('First step: choose a folder for the builds Lattice Aspect installs');
    expect(none).toContain('aria-label="Choose the engines folder"');
    expect(none).toContain('placeholder="Full path, such as D:\\Engines"');
    const chosen = render(report());
    expect(chosen).toContain('Builds are installed in <code class="sy-path">D:\\Engines</code>, on a drive with 500 GiB free of 1000 GiB.');
    expect(chosen).toContain('Another folder');
  });

  it('cannot change while builds are recorded there, or while an install runs', () => {
    const html = render(report({}, [{ ...VULKAN, installs: [INSTALL] }]));
    expect(html).toContain('To choose another folder, remove the builds installed here first');
    expect(html).not.toContain('aria-label="Choose the engines folder"');
  });
});

describe('Engines: a llama.cpp build in each state', () => {
  it('not checked: Check for a newer build, and no Install yet', () => {
    const r = row(render(report()), 'llama.cpp server (Vulkan)');
    expect(r).toContain('>Check for a newer build</button>');
    expect(r).not.toContain('Install b');
  });

  it('checked with an update: the tag, the files and sizes, the room it needs as an estimate, and Install', () => {
    const checked: EngineRowView = { ...VULKAN, installs: [{ ...INSTALL, tag: 'b7000', dir: 'D:\\Engines\\llama-cpp-vulkan\\b7000' }], check: { engine: VULKAN.id, at: AT, tag: 'b7136', publishedAt: '2026-11-20T08:00:00Z', assets: [{ name: 'llama-b7136-bin-win-vulkan-x64.zip', bytes: 20 * MIB }], installed: false, update: true, room: { downloadBytes: 20 * MIB, unpackEstimateBytes: 80 * MIB, neededBytes: 100 * MIB, freeBytes: 500 * GIB, enough: true } } };
    const r = row(render(report({}, [checked])), 'llama.cpp server (Vulkan)');
    expect(r).toContain('Newest build <b>b7136</b>, published 2026-11-20: <span class="sy-ok">an update: a newer build than the one installed</span>');
    expect(r).not.toContain('prerelease');
    expect(r).toContain('llama-b7136-bin-win-vulkan-x64.zip (20 MiB). It needs about 100 MiB: 20 MiB to download and an estimated 80 MiB to unpack; the drive has 500 GiB free.');
    expect(r).toContain('<button type="button" class="btn sm primary">Install b7136</button>');
    expect(r).toContain('>Check again</button>');
    expect(r).toContain('Installed: <b>b7000</b>');
    // without a folder, or short of room, Install is offered but disabled with the reason
    const noRoom = row(render(report({}, [{ ...checked, check: { ...checked.check!, room: { ...checked.check!.room!, freeBytes: 10 * MIB, enough: false } } }])), 'llama.cpp server (Vulkan)');
    expect(noRoom).toContain('<button type="button" class="btn sm primary" disabled="">Install b7136</button>');
    expect(noRoom).toContain('Not enough room on the engines folder&#x27;s drive.');
    expect(row(render(report({ folder: null }, [checked])), 'llama.cpp server (Vulkan)')).toContain('Choose the engines folder first.');
  });

  it('a build GitHub marks a prerelease says so in the faint style (llama.cpp marks every build so)', () => {
    const pre: EngineRowView = { ...VULKAN, check: { engine: VULKAN.id, at: AT, tag: 'b12628', publishedAt: '2026-11-22T06:53:00Z', prerelease: true, assets: [{ name: 'llama-b12628-bin-win-vulkan-x64.zip', bytes: 38_877_458 }], installed: false, update: null, room: { downloadBytes: 38_877_458, unpackEstimateBytes: 155_509_832, neededBytes: 194_387_290, freeBytes: 500 * GIB, enough: true } } };
    const r = row(render(report({}, [pre])), 'llama.cpp server (Vulkan)');
    expect(r).toContain('Newest build <b>b12628</b>, published 2026-11-22: <span>not installed</span>');
    expect(r).toContain('<p class="faint tiny">GitHub marks this build a prerelease.</p>');
    expect(r).toContain('<button type="button" class="btn sm primary">Install b12628</button>');
    // the finer sizes C3 added for choices: 148 MiB to unpack reads as MiB, not as 0.1 GiB
    expect(r).toContain('llama-b12628-bin-win-vulkan-x64.zip (37 MiB). It needs about 185 MiB: 37 MiB to download and an estimated 148 MiB to unpack');
  });

  it('checked and a problem: said in its words, with Check again', () => {
    const r = row(render(report({}, [{ ...VULKAN, check: { engine: VULKAN.id, at: AT, problem: 'GitHub\'s limit on requests without a sign-in is used up for now (it allows 60 an hour from one address). Try again in about 12 minutes. Nothing was read.' } }])), 'llama.cpp server (Vulkan)');
    expect(r).toContain('Try again in about 12 minutes.');
    expect(r).toContain('class="sy-warn"');
    expect(r).toContain('>Check again</button>');
  });

  it('installing: the steps, the files, the download running now, Cancel; installed: the build with Remove', () => {
    const view: InstallView = {
      id: 'aa11bb22', engine: VULKAN.id, engineName: VULKAN.name, state: 'running', step: 'download', tag: 'b7136', startedAt: AT,
      steps: [{ step: 'release', state: 'done', detail: 'b7136, published 2026-11-20: 1 file, 30.0 MiB.' }, { step: 'download', state: 'running' }, { step: 'unpack', state: 'waiting' }, { step: 'check', state: 'waiting' }, { step: 'place', state: 'waiting' }],
      files: [{ name: 'llama-b7136-bin-win-vulkan-x64.zip', bytes: 30 * MIB, state: 'downloading' }],
      download: { id: 'd1', state: 'downloading', source: 'https://github.com/ggml-org/llama.cpp/releases/download/b7136/llama-b7136-bin-win-vulkan-x64.zip', folder: 'D:\\Engines\\.downloads', fileName: 'llama-b7136-bin-win-vulkan-x64.zip', target: 'D:\\Engines\\.downloads\\llama-b7136-bin-win-vulkan-x64.zip', receivedBytes: 12 * MIB, totalBytes: 30 * MIB, resumedFrom: 0, bytesPerSecond: 4 * MIB, startedAt: AT, checksum: { expected: 'a'.repeat(64), source: 'list', sourceDetail: 'the release b7136 on GitHub', verified: null } },
    };
    const html = render(report({ install: view }));
    const r = row(html, 'llama.cpp server (Vulkan)');
    expect(r).toContain('aria-label="Install of llama.cpp server (Vulkan)"');
    expect(r).toContain('Installing: llama.cpp server (Vulkan) b7136');
    expect(r).toContain('Read the release · done: b7136, published 2026-11-20: 1 file, 30.0 MiB.');
    expect(r).toContain('Download · now');
    expect(r).toContain('Unpack · waiting');
    expect(r).toContain('llama-b7136-bin-win-vulkan-x64.zip</span> · 30.0 MiB · downloading');
    expect(r).toContain('Downloading: llama-b7136-bin-win-vulkan-x64.zip');
    expect(r).toContain('>Cancel</button>');
    // while it runs, no other row offers to remove or install, and the folder is locked
    expect(html).toContain('The folder cannot change while an install runs.');
    // installed: the build, when, its files and size, its folder, Remove
    const done = row(render(report({}, [{ ...VULKAN, installs: [INSTALL] }])), 'llama.cpp server (Vulkan)');
    expect(done).toMatch(/Installed: <b>b7136<\/b>, [^,]+, 85 files, 90\.0 MiB, in <code class="sy-path">D:\\Engines\\llama-cpp-vulkan\\b7136<\/code>/);
    expect(done).toContain('>Remove</button>');
  });

  it('failed: which step and why, in plain words, and no Cancel', () => {
    const failed: InstallView = {
      id: 'cc33dd44', engine: VULKAN.id, engineName: VULKAN.name, state: 'failed', step: 'unpack', tag: 'b7136', startedAt: AT, endedAt: AT, files: [{ name: 'llama-b7136-bin-win-vulkan-x64.zip', bytes: 30 * MIB, state: 'done' }], download: null,
      steps: [{ step: 'release', state: 'done' }, { step: 'download', state: 'done' }, { step: 'unpack', state: 'failed', detail: 'llama-b7136-bin-win-vulkan-x64.zip is refused whole: "../evil.dll" climbs out with "..". It was deleted.' }, { step: 'check', state: 'waiting' }, { step: 'place', state: 'waiting' }],
      detail: 'Failed at "unpack": llama-b7136-bin-win-vulkan-x64.zip is refused whole: "../evil.dll" climbs out with "..". It was deleted. Nothing is installed, and the downloads were deleted.',
    };
    const html = renderToStaticMarkup(createElement(InstallProgress, { v: failed }));
    expect(html).toContain('Failed: llama.cpp server (Vulkan) b7136');
    expect(html).toContain('<li class="sy-bad">Unpack · failed: llama-b7136-bin-win-vulkan-x64.zip is refused whole');
    expect(html).toContain('<p class="tiny sy-bad" role="alert">Failed at &quot;unpack&quot;');
    expect(html).not.toContain('>Cancel</button>');
  });
});

describe('Engines: the rows that are not installed here', () => {
  it('a ROCm build says whether hipblas.dll was found', () => {
    const html = render(report());
    expect(row(html, 'llama.cpp server (ROCm)')).toContain('<p class="sy-warn tiny">Needs the AMD HIP SDK: hipblas.dll was not found on this PC.</p>');
    const found = render(report({}, [{ ...ROCM, hipblas: { found: true, where: 'C:\\HIP\\bin\\hipblas.dll', text: 'hipblas.dll was found at C:\\HIP\\bin\\hipblas.dll, which this build needs.' } }]));
    expect(row(found, 'llama.cpp server (ROCm)')).toContain('<p class="tiny">hipblas.dll was found at C:\\HIP\\bin\\hipblas.dll, which this build needs.</p>');
  });

  it('winget: the two lines to copy and run by hand, and nothing to install', () => {
    const r = row(render(report()), 'llama.cpp server (winget)');
    expect(r).toContain('Lattice Aspect does not run winget.');
    expect(r).toContain('<code class="sy-path">winget install ggml.llamacpp</code>');
    expect(r).toContain('<code class="sy-path">winget upgrade ggml.llamacpp</code>');
    expect(r.match(/>Copy<\/button>/g)).toHaveLength(2);
    expect(r).not.toContain('Check for a newer build');
  });

  it('an installer page: Open its installer page in the browser, with what detection found', () => {
    const r = row(render(report()), 'Ollama');
    expect(r).toContain('<a href="https://ollama.com/download/windows" target="_blank" rel="noreferrer">Open its installer page</a>');
    expect(r).toContain('Found on this PC: C:\\Users\\u\\AppData\\Local\\Programs\\Ollama\\ollama.exe.');
    expect(r).not.toContain('<button');
  });

  it('a .7z and a container: Not installable here yet, with no button', () => {
    const html = render(report());
    expect(row(html, 'ComfyUI portable (AMD)')).toContain('Not installable here yet: its release file ComfyUI_windows_portable_amd.7z is not a .zip');
    expect(row(html, 'ComfyUI portable (AMD)')).not.toContain('<button');
    expect(row(html, 'llama.cpp server (ROCm container)')).toContain('Not installable here yet: container engines come in a later package.');
    expect(row(html, 'llama.cpp server (ROCm container)')).not.toContain('<button');
  });

  it('LM Studio and Strata: detected, never installed, each with its installer page', () => {
    const html = render(report());
    expect(row(html, 'LM Studio')).toContain('<span class="sw-badge">detected</span>');
    expect(row(html, 'LM Studio')).toContain('Not found on this PC.');
    expect(row(html, 'LM Studio')).toContain('<a href="https://lmstudio.ai/download" target="_blank" rel="noreferrer">Open its installer page</a>');
    expect(row(html, 'Strata')).toContain('Not looked for yet: detection has not run.');
  });
});
