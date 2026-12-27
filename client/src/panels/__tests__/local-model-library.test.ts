import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HardwareProfile } from '@shared/local-hardware';
import type { DownloadView, LibraryModel, LibraryReport, SetView } from '@shared/local-models';
import { hubLook, type HubListing } from '@shared/local-hub';
import { DownloadProgress, ModelsView, SetProgress, libraryFit } from '../LocalModelLibrary';

/** Local models › Models (upgrade plan 4.3, 2026-11-10): the model manager as drawn. Every path is a stand-in. */

const GIB = 1024 ** 3;
const AT = new Date(Date.now() - 5_000).toISOString();
const HARDWARE: HardwareProfile = {
  at: AT, tookMs: 1, platform: 'win32', left: [], routes: [], sources: [], notes: [],
  gpus: [{ id: 'c0', name: 'Card A', vendor: 'other', vendorId: null, deviceId: null, driver: null, integrated: { value: false, source: 'name' },
    dedicatedTotalBytes: { value: 24 * GIB, source: 'dxgi-registry' }, dedicatedUsedBytes: { value: 4 * GIB, source: 'gpu-counters' }, dedicatedFreeBytes: { value: 20 * GIB, source: 'gpu-counters' } }],
  memory: { totalBytes: { value: 32 * GIB, source: 'node-os' }, freeBytes: { value: 16 * GIB, source: 'node-os' } },
};
const FOLDER = 'D:\\Stand-in\\Models';
const MODEL: LibraryModel = {
  id: 'abc123def456', folder: FOLDER, path: `${FOLDER}\\tiny-Q4_K_M.gguf`, relative: 'tiny-Q4_K_M.gguf', fileName: 'tiny-Q4_K_M.gguf', format: 'gguf', role: 'model', bytes: 5 * GIB,
  parts: { found: 1, expected: null }, modifiedAt: AT, usedBy: [{ profileId: 'aaaa0001', name: 'Tiny on llama.cpp', state: 'running' }],
  header: { state: 'read', readBytes: 4096, facts: { version: 3, architecture: 'llama', name: 'Tiny Test', sizeLabel: '8B', parameters: 8.03e9, quantization: 'Q4_K_M', quantSource: 'header', contextLength: 32768, layers: 32, kvHeads: 8, keyLength: 128, valueLength: 128, tensorCount: 291, headerBytes: 4096, splitCount: null, kind: null, notes: [] } },
};
const empty: LibraryReport = { at: AT, tookMs: 1, folders: [], models: [], download: null, notes: ['No folder is in the library yet.'] };
const withModels: LibraryReport = {
  ...empty, notes: [],
  folders: [{ path: FOLDER, state: 'ok', modelCount: 2, modelBytes: 5 * GIB + 900_000_000, folderBytes: 6 * GIB, fileCount: 4, drive: { freeBytes: 200 * GIB, totalBytes: 1000 * GIB },
    partials: [{ fileName: 'next.gguf', path: `${FOLDER}\\next.gguf.part`, bytes: 1 * GIB, totalBytes: 4 * GIB, url: 'https://example.invalid/next.gguf', startedAt: AT }] }],
  models: [MODEL, { ...MODEL, id: 'p', path: `${FOLDER}\\mmproj-f16.gguf`, relative: 'mmproj-f16.gguf', fileName: 'mmproj-f16.gguf', role: 'projector', bytes: 900_000_000, usedBy: [] }],
};
const render = (props: Parameters<typeof ModelsView>[0]) => renderToStaticMarkup(createElement(ModelsView, props));
const download = (d: Partial<DownloadView>): DownloadView => ({ id: 'd1', state: 'downloading', source: 'https://example.invalid/next.gguf', folder: FOLDER, fileName: 'next.gguf', target: `${FOLDER}\\next.gguf`, receivedBytes: 1 * GIB, totalBytes: 4 * GIB, resumedFrom: 0, bytesPerSecond: 50 * 1024 * 1024, startedAt: AT, checksum: { expected: null, source: null, verified: null }, ...d });

describe('Models: the model manager', () => {
  it('with no folder, shows one clear first step and nothing else to do', () => {
    const html = render({ report: empty });
    expect(html).toContain('First step: add the folder where your model files are kept');
    expect(html).toContain('aria-label="Add a model folder"');
    expect(html).not.toContain('Download a model');
    expect(html).not.toContain('No folder is in the library yet.');
  });

  it('shows each folder\'s disk use and free space, each model\'s facts, fit and profiles, and a kept part', () => {
    const html = render({ report: withModels, hardware: HARDWARE });
    expect(html).toContain('2 models, 5.8 GiB');
    expect(html).toContain('6.0 GiB in 4 files');
    expect(html).toContain('200 GiB free of 1000 GiB');
    expect(html).toContain('Tiny Test');
    expect(html).toContain('llama · 8.0 billion parameters · Q4_K_M · up to 32,768 tokens');
    expect(html).toContain('Used by Tiny on llama.cpp (running).');
    expect(html).toMatch(/Estimate: Likely to fit on Card A/);
    expect(html).toContain('What cannot be known without loading it');
    expect(html).toContain('A vision projector');
    expect(html).toContain('next.gguf: 1.0 GiB of 4.0 GiB kept from a download that stopped.');
    expect(html).toContain('>Resume<');
    expect(html).toContain('>Discard<');
    expect(html).toContain('Download a model');
    expect(html).toContain('Lattice Aspect never removes a model file');
    expect(html).not.toMatch(/>Delete</);
  });

  it('says the hardware is not read yet rather than guessing a fit', () => {
    const fit = libraryFit(MODEL, undefined, 8192);
    expect(typeof fit === 'object' && fit.verdict).toBe('unknown');
    expect(render({ report: withModels })).toContain('Estimate: The hardware has not been read yet');
  });

  it('shows a download\'s progress with Cancel, and its result in words', () => {
    const running = renderToStaticMarkup(createElement(DownloadProgress, { d: download({ checksum: { expected: 'a'.repeat(64), source: 'you', verified: null } }) }));
    expect(running).toContain('role="progressbar"');
    expect(running).toContain('aria-valuenow="25"');
    expect(running).toContain('1.0 GiB of 4.0 GiB · 50.0 MiB/s · ~1 min 2 s left');
    expect(running).toContain('It must have the SHA-256 you gave');
    expect(running).toContain('>Cancel<');
    const done = renderToStaticMarkup(createElement(DownloadProgress, { d: download({ state: 'done', receivedBytes: 4 * GIB, detail: 'Not verified: no checksum was given or offered by the server, so only its size was checked.' }) }));
    expect(done).toContain('Downloaded: next.gguf');
    expect(done).toContain('Not verified');
    expect(done).not.toContain('>Cancel<');
    const failed = renderToStaticMarkup(createElement(DownloadProgress, { d: download({ state: 'failed', detail: 'The checksum does not match.' }) }));
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('sy-bad');
  });
});

// ---------------------------------------------------------------------------------------------------- from Hugging Face

const REV = 'c'.repeat(40);
const h = (n: number) => n.toString(16).padStart(64, '0');
const LISTING: HubListing = {
  repo: 'someone/tiny-GGUF', revision: 'main', sha: REV, gated: false, licence: 'apache-2.0', truncated: false, skipped: 0,
  files: [
    { path: 'README.md', bytes: 2000, sha256: null }, { path: 'tiny-Q4_K_M.gguf', bytes: 4 * GIB, sha256: h(1) }, { path: 'tiny-Q8_0.gguf', bytes: 8 * GIB, sha256: h(2) },
    { path: 'big/tiny-BF16-00001-of-00003.gguf', bytes: 9 * GIB, sha256: h(3) }, { path: 'big/tiny-BF16-00003-of-00003.gguf', bytes: 9 * GIB, sha256: h(4) }, { path: 'mmproj-tiny-F16.gguf', bytes: 800 * 1024 * 1024, sha256: h(5) },
  ],
};
const LOOK = hubLook(LISTING, HARDWARE);
const set = (s: Partial<SetView>): SetView => ({
  id: 's1', state: 'running', repo: 'someone/tiny-GGUF', revision: REV, from: "Hugging Face's file list", folder: FOLDER, dir: `${FOLDER}\\someone--tiny-GGUF`, current: 1, totalBytes: 4 * GIB + 800 * 1024 * 1024, doneBytes: 4 * GIB + 200 * 1024 * 1024, startedAt: AT,
  files: [{ path: 'tiny-Q4_K_M.gguf', bytes: 4 * GIB, sha256: h(1), state: 'done', detail: 'Saved and verified.' }, { path: 'mmproj-tiny-F16.gguf', bytes: 800 * 1024 * 1024, sha256: h(5), state: 'downloading' }], ...s,
});
const block = (html: string) => html.slice(html.indexOf('aria-label="From Hugging Face"'));

describe('Models: From Hugging Face', () => {
  it('before Look: the repository and revision fields, Look, and what Look does; nothing chosen', () => {
    const html = block(render({ report: withModels }));
    expect(html).toContain('From Hugging Face');
    expect(html).toContain('placeholder="owner/name"');
    expect(html).toContain('placeholder="main"');
    expect(html).toMatch(/<button type="submit" class="btn sm" disabled="">Look<\/button>/);
    expect(html).toContain('Public repositories need no token. Gated or private repositories use your optional token above (sent to huggingface.co only). Nothing is downloaded until you click Download set.');
    expect(html).not.toContain('Download set</button>');
  });

  it('the choices as rows with size and a short fit, the incomplete one not offered, the projector as an option; nothing picked for you', () => {
    const html = block(render({ report: withModels, hardware: HARDWARE, hub: { look: LOOK } }));
    expect(html).toContain(`<b>someone/tiny-GGUF</b> at ${REV.slice(0, 10)} (main) · licence apache-2.0 · public · 6 files`);
    expect(html).toContain('role="radiogroup" aria-label="Choices"');
    expect(html).toMatch(/aria-label="Choice Q4_K_M"[^>]*><input type="radio"[^>]*\/><span class="lp-dev-name">Q4_K_M<\/span><span class="lp-dev-mem">1 file<\/span><span class="lp-dev-mem">4\.00 GiB<\/span><span><\/span><span class="lp-dev-fit sy-ok">Weights fit on one card<\/span>/);
    expect(html).toContain('2 of 3 files in big/');
    expect(html).toContain('Not offered: Only 2 of its 3 files are listed, so it is incomplete and not offered.');
    expect(html).toContain('Each fit is an estimate from the size alone');
    expect(html).toContain('aria-label="Projector mmproj-tiny-F16.gguf"');
    expect(html).toContain('Optional, for image input');
    expect(html).not.toMatch(/type="radio"[^>]*checked/);
    expect(html).toContain('Pick a choice to see its set.');
  });

  it('a chosen choice shows its whole estimate, the set\'s files and total, the folder with its free space, and Download set', () => {
    const html = block(render({ report: withModels, hardware: HARDWARE, hub: { look: LOOK, initialChoice: '/tiny-Q4_K_M' } }));
    expect(html).toMatch(/Estimate for Q4_K_M: The weights fit on Card A, with .* left for the context\. Whether 8,192 tokens fit in that is unknown\./);
    expect(html).toContain('aria-label="Files of the set"');
    expect(html).toContain('1 file, 4.00 GiB in all, each checked against the SHA-256 in Hugging Face&#x27;s file list.');
    expect(html).toContain('200 GiB free on its drive.');
    expect(html).toContain('Check the SHA-256 of files already there');
    expect(html).toContain(`${FOLDER}\\someone--tiny-GGUF`);
    expect(html).toMatch(/<button type="button" class="btn sm primary">Download set<\/button>/);
  });

  it('a gated repository is shown as such and nothing is offered without a token, and offered when authenticated', () => {
    const html = block(render({ report: withModels, hardware: HARDWARE, hub: { look: hubLook({ ...LISTING, gated: 'manual' }, HARDWARE) } }));
    expect(html).toContain('gated (manual)');
    expect(html).toContain('Gated (manual): accept its terms on Hugging Face and connect a read-only Hugging Face token above.');
    expect(html).not.toMatch(/type="radio"(?![^>]*disabled)/);
    expect(html).not.toContain('Pick a choice');
    const authedHtml = block(render({ report: withModels, hardware: HARDWARE, hub: { look: hubLook({ ...LISTING, gated: 'manual' }, HARDWARE, { authenticated: true }) } }));
    expect(authedHtml).toContain('your saved Hugging Face token will be sent to huggingface.co only');
    expect(authedHtml).toContain('Pick a choice to see its set.');
  });

  it('optional Hugging Face account card renders only account name and token role, never a token', () => {
    const noneHtml = render({ report: withModels, hubAuth: { state: 'none', account: null } });
    expect(noneHtml).toContain('Hugging Face account (optional)');
    expect(noneHtml).toContain('Not connected. Public models work without a token.');
    expect(noneHtml).toContain('type="password"');
    expect(noneHtml).toContain('autoComplete="new-password"');
    expect(noneHtml).toContain('never across cross-origin redirects');
    expect(noneHtml).toContain('Agents never see the token, and nothing an agent or the voice starts uses it.');
    const savedHtml = render({ report: withModels, hubAuth: { state: 'saved', account: { name: 'alice-dev', role: 'fineGrained' } } });
    expect(savedHtml).toContain('Connected as alice-dev (fine-grained).');
    expect(savedHtml).toContain('>Replace<');
    expect(savedHtml).toContain('>Check<');
    expect(savedHtml).toContain('>Remove<');
    const writeHtml = render({ report: withModels, hubAuth: { state: 'saved', account: { name: 'alice-dev', role: 'write' }, note: 'This token has write access.' } });
    expect(writeHtml).toContain('Connected as alice-dev (write).');
    expect(writeHtml).toContain('This token has write access.');
  });

  it('a repository with no GGUF says so in plain words; a failed Look says why', () => {
    const none = block(render({ report: withModels, hub: { look: hubLook({ ...LISTING, files: [{ path: 'model.safetensors', bytes: GIB, sha256: h(9) }] }, null) } }));
    expect(none).toContain('This repository has no GGUF files. Lattice Aspect fetches GGUF sets from Hugging Face; other formats are fetched by address.');
    expect(none).not.toContain('radiogroup');
    const failed = block(render({ report: withModels, hub: { error: 'No repository of that name, or it is private.' } }));
    expect(failed).toContain('role="alert">No repository of that name, or it is private.');
  });

  it('while a set runs: the file it is on, file 2 of 2, the whole set\'s bytes and Cancel; the address form does not show its file', () => {
    const d = download({ fileName: 'mmproj-tiny-F16.gguf', set: 'someone/tiny-GGUF', receivedBytes: 200 * 1024 * 1024, totalBytes: 800 * 1024 * 1024, checksum: { expected: h(5), source: 'list', sourceDetail: "Hugging Face's file list", verified: null } });
    const html = render({ report: { ...withModels, download: d, set: set({}) }, hub: { look: LOOK } });
    const top = html.slice(0, html.indexOf('aria-label="From Hugging Face"'));
    expect(top).not.toContain('Download of mmproj-tiny-F16.gguf');
    const b = block(html);
    expect(b).toContain('Downloading the set: someone/tiny-GGUF · file 2 of 2');
    expect(b).toContain('4.2 GiB of 4.8 GiB for the whole set');
    expect(b).toContain('Download of mmproj-tiny-F16.gguf');
    expect(b).toContain('It must have the SHA-256 in Hugging Face&#x27;s file list');
    expect(b).toMatch(/<button type="button" class="btn sm ghost">Cancel<\/button>/);
    expect(b.match(/>Cancel</g)).toHaveLength(1);
  });

  it('when a set ends: what was saved and verified, or which file failed and why', () => {
    const done = renderToStaticMarkup(createElement(SetProgress, { set: set({ state: 'done', current: null, doneBytes: 4 * GIB + 800 * 1024 * 1024, detail: '2 files saved and verified. In D:\\Stand-in\\Models\\someone--tiny-GGUF.', files: [{ path: 'tiny-Q4_K_M.gguf', bytes: 4 * GIB, sha256: h(1), state: 'done', detail: 'Saved and verified.' }, { path: 'mmproj-tiny-F16.gguf', bytes: 800 * 1024 * 1024, sha256: h(5), state: 'present', detail: 'Already there, not checked.' }] }), download: null }));
    expect(done).toContain('Set downloaded: someone/tiny-GGUF');
    expect(done).toContain('class="tiny sy-ok"');
    expect(done).toContain('tiny-Q4_K_M.gguf</span> · 4.00 GiB · Saved and verified.');
    expect(done).toContain('Already there, not checked.');
    expect(done).not.toContain('>Cancel<');
    const failed = renderToStaticMarkup(createElement(SetProgress, { set: set({ state: 'failed', current: null, detail: 'File 2 of 2, mmproj-tiny-F16.gguf, failed: The checksum does not match.', files: [{ path: 'tiny-Q4_K_M.gguf', bytes: 4 * GIB, sha256: h(1), state: 'done', detail: 'Saved and verified.' }, { path: 'mmproj-tiny-F16.gguf', bytes: 800 * 1024 * 1024, sha256: h(5), state: 'failed', detail: 'The checksum does not match.' }] }), download: null }));
    expect(failed).toContain('Set failed: someone/tiny-GGUF');
    expect(failed).toContain('role="alert">File 2 of 2, mmproj-tiny-F16.gguf, failed: The checksum does not match.');
    expect(failed).toContain('<li class="sy-bad"><span class="sy-path">mmproj-tiny-F16.gguf</span> · 800 MiB · failed</li>');
  });

  it('a part kept from a set says to resume it with Download set, not by its address', () => {
    const report: LibraryReport = { ...withModels, folders: [{ ...withModels.folders[0]!, partials: [{ fileName: 'tiny-Q4_K_M.gguf', path: `${FOLDER}\\someone--tiny-GGUF\\tiny-Q4_K_M.gguf.part`, bytes: GIB, totalBytes: 4 * GIB, url: 'https://hub.example/x', startedAt: AT, set: 'someone/tiny-GGUF' }] }] };
    const html = render({ report });
    expect(html).toContain('kept from the set from someone/tiny-GGUF. Look at someone/tiny-GGUF again and Download set with the same choice to resume it.');
    expect(html).not.toContain('>Resume<');
  });

  it('R2: ModelsView renders a tight fit with sy-warn (never sy-ok) and its one-sentence note', () => {
    const rtx4080: HardwareProfile = {
      ...HARDWARE,
      gpus: [{ id: 'nv', name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vendorId: '10de', deviceId: '2702', driver: null, integrated: { value: false, source: 'vulkaninfo' }, drivesDisplay: { value: true, source: 'display-config' }, dedicatedTotalBytes: { value: 16376 * 1024 ** 2, source: 'nvidia-smi' }, dedicatedUsedBytes: { value: Math.round(4.42 * GIB), source: 'nvidia-smi' }, dedicatedFreeBytes: { value: Math.round(11.263 * GIB), source: 'nvidia-smi' } }],
    };
    // 7.90 GiB weights + 1.00 GiB KV @ 8,192 default window + 0.016 GiB scratch = 8.916 GiB vs 9.063 GiB room -> +0.147 GiB tight
    const tightModel: LibraryModel = { ...MODEL, bytes: Math.round(7.90 * GIB) };
    const html = render({ report: { ...withModels, models: [tightModel] }, hardware: rtx4080 });
    expect(html).toContain('class="tiny sy-warn" role="status">Estimate: Tight, may spill: it fits on NVIDIA GeForce RTX 4080 SUPER');
    expect(html).toContain('Tight, may spill: the estimate is within its 0.5 GiB error');
  });
});
