import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MINIMAX_H3_T2V as H3 } from '@shared/local-media-recipe-h3';
import { Z_IMAGE_TURBO as Z } from '@shared/local-media-recipe-zimage';
import { recipeBytes, shownValues, type StudioValues } from '@shared/local-media-recipes';
import { NO_COMFY_TEXT, type RecipeView, type StudioItem, type StudioReport } from '@shared/local-media-studio';
import { CreativeStudioView, engineWords, type CreativeStudioViewProps } from '../CreativeStudio';
import { savedPlace, savePlace } from '../StudioRunOn';
import { LocalMediaView } from '../LocalMedia';
import { MEDIA_MODES } from '../media-modes';
import { panelType } from '../registry';

/**
 * Creative Studio's states (2026-11-22; docs/LOCAL-MEDIA.md, "Creative Studio"), drawn from fixtures: nothing set up, not
 * ready, ready, starting ComfyUI, running, done, failed in plain words, cancelled, and the gallery. Nothing is fetched.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const { graph: _graph, ...recipe } = H3;
const T0 = Date.parse('2026-11-22T14:00:00.000Z');
const VALUES: StudioValues = { prompt: 'A lighthouse on a basalt cliff at dusk.', seconds: 5, shape: 'wide', size: 'draft', seed: 1234 };
const view = (more: Partial<RecipeView> = {}): RecipeView => ({ recipe, readiness: 'ready', files: H3.files.map((f) => ({ ...f, found: f.name })), missing: [], note: 'As ComfyUI listed its model files at 14:02.', bytes: recipeBytes(H3), ...more });
const report = (more: Partial<StudioReport> = {}): StudioReport => ({ recipes: [view()], comfy: { state: 'running', profile: 'ComfyUI', port: 8188, line: 'ComfyUI 0.42.1 is running on the AMD Radeon AI PRO R9700' }, results: [], limits: { keep: 200, runLimitMin: 20, pollSec: 1.5 }, ...more });
const item = (more: Partial<StudioItem> = {}): StudioItem => ({ id: 'a1b2c3d4', state: 'done', recipe: H3.id, recipeName: H3.name, kind: 'video', prompt: VALUES.prompt as string, values: VALUES, shown: shownValues(H3, VALUES), requestedAt: new Date(T0).toISOString(), startedAt: new Date(T0 + 12_000).toISOString(), endedAt: new Date(T0 + 72_000).toISOString(), seconds: 60, profileName: 'ComfyUI', files: [{ kind: 'video', filename: 'MiniMax_H3_00001_.mp4', path: 'F:\\C\\ComfyUI\\output\\studio\\MiniMax_H3_00001_.mp4', folder: 'F:\\C\\ComfyUI\\output\\studio', url: '/api/local-media/studio/results/a1b2c3d4/file?i=0' }], ...more });
const draw = (props: Partial<CreativeStudioViewProps> = {}) => renderToStaticMarkup(createElement(CreativeStudioView, { now: T0 + 35_000, report: report(), ...props }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/\s+/g, ' ');

describe('Creative Studio: Run on', () => {
  const PLACES = [{ id: 'pc', label: 'This PC', kind: 'pc' as const, ready: true }, { id: 'away-0a1b2c3d', label: 'Workstation', kind: 'mine' as const, ready: true, note: 'Radeon AI PRO R9700' }];
  const away = (more: Partial<StudioReport> = {}) => report({ on: 'away-0a1b2c3d', places: PLACES, ...more });
  const createOff = (html: string) => /<button[^>]*cs-create[^>]*>/.exec(html)![0].includes('disabled');
  it('is not there while this PC is the only place', () => { expect(text(draw())).not.toContain('Run on'); });
  it('shows each place, the one chosen, and what is in the way there', () => {
    const html = draw({ report: away({ places: [PLACES[0]!, { ...PLACES[1]!, busy: true }, { id: 'away-11111111', label: 'Old box', kind: 'mine', ready: false }] }), on: 'away-0a1b2c3d', initial: { recipe: H3.id, values: VALUES } });
    expect(html).toMatch(/aria-checked="true"[^>]*><span>Workstation/); expect(text(html)).toContain('Workstation Making one now'); expect(text(html)).toContain('Old box Not ready');
    expect(createOff(html)).toBe(false);
  });
  it('waits with Create until the place chosen has answered', () => { expect(createOff(draw({ report: away(), on: 'pc', initial: { recipe: H3.id, values: VALUES } }))).toBe(true); });
  it('says what someone else’s computer sees as soon as it is picked, and nothing of the kind for your own', () => {
    const theirs = { id: 'shared-0a1b2c3d', label: 'Robin’s Workstation', kind: 'shared' as const, ready: true };
    const t = (on: string) => text(draw({ report: away({ places: [...PLACES, theirs] }), on, initial: { recipe: H3.id, values: VALUES } }));
    expect(t('shared-0a1b2c3d')).toContain('can be seen on Robin’s Workstation. They are deleted there once you have the result.');
    for (const on of ['pc', 'away-0a1b2c3d']) expect(t(on)).not.toContain('can be seen on');
  });
  it('remembers the place chosen, your own or one shared with you, and nothing else', () => {
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) });
    try {
      for (const id of ['away-0a1b2c3d', 'shared-0a1b2c3d']) { savePlace(id); expect(savedPlace()).toBe(id); }
      savePlace('elsewhere'); expect(savedPlace()).toBe('pc');
      savePlace('pc'); expect(kept.size).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });
  it('speaks of that computer, not of setting ComfyUI up here', () => {
    const t = text(draw({ report: away({ comfy: { state: 'none', detail: 'Workstation isn’t connected.' } }), on: 'away-0a1b2c3d' }));
    expect(t).toContain('Workstation isn’t ready'); expect(t).toContain('Workstation isn’t connected.'); expect(t).toContain('Open Other computers'); expect(t).not.toContain(NO_COMFY_TEXT);
    expect(engineWords({ state: 'stopped' }, 'Workstation').text).toBe('Create starts ComfyUI on Workstation first');
  });
});

describe('Creative Studio: its place', () => {
  it('points local H3 users on the R9700 to the memory settings until the selected profile uses them', () => {
    const card = { vendor: 'amd', name: 'AMD Radeon AI PRO R9700', memoryBytes: 32 * 1024 ** 3 } as const;
    const r = report({ card });
    const hint = 'To reduce memory use on this card';
    expect(text(draw({ report: r }))).toContain(hint);
    expect(text(draw({ report: r, computeSelected: true }))).not.toContain(hint);
    expect(text(draw({ report: report({ card, comfy: { ...r.comfy, h3MemoryPreset: true } }) }))).not.toContain(hint);
    expect(text(draw({ report: report({ card: { ...card, name: 'AMD Radeon RX 9070' } }) }))).not.toContain(hint);
    expect(text(draw({ report: r, initial: { kind: 'image' } }))).not.toContain(hint);
  });

  it('is the first of Image and video\'s two modes, the one the panel opens on, and draws itself where the mode is shown', () => {
    expect(MEDIA_MODES.map((t) => t.label)).toEqual(['Creative Studio', 'Advanced Workflow Editor']);
    expect(panelType('local-media')!.parse({ mediaMode: 'studio' })).toEqual({ mediaMode: 'studio' });
    const html = renderToStaticMarkup(createElement(LocalMediaView, { visible: false }));
    expect(html).toContain('aria-selected="true" aria-pressed="true">Creative Studio<');
    expect(html).toContain('<section class="cs" aria-label="Creative Studio"><p class="faint cs-load">Opening Creative Studio…</p></section>');
    expect(html).not.toContain('Reading ComfyUI on this PC…');
    // not a tab of its own: Setup's tabs are ComfyUI, Servers and Your own workflows
    const setup = renderToStaticMarkup(createElement(LocalMediaView, { door: true })).split('aria-label="Setup tabs"')[1]!;
    expect(setup.slice(0, setup.indexOf('</div>'))).toMatch(/>ComfyUI<\/button>.*>Servers<\/button>.*>Your own workflows<\/button>$/);
    expect(setup.slice(0, setup.indexOf('</div>'))).not.toContain('Creative Studio');
  });
});

describe('Creative Studio: its states', () => {
  it('reading, and failing to read', () => {
    expect(draw({ report: undefined })).toContain('Opening Creative Studio…');
    expect(draw({ report: undefined, error: 'boom' })).toContain('Creative Studio could not be read: boom');
  });

  it('nothing set up: one sentence pointing at Set up, and Create waits', () => {
    const html = draw({ report: report({ comfy: { state: 'none' }, recipes: [view({ readiness: 'no-comfyui', files: H3.files.map((f) => ({ ...f })), note: undefined })] }) });
    expect(text(html)).toContain(NO_COMFY_TEXT.replace(/&#x27;/g, '\''));
    expect(html).toContain('>Set up ComfyUI</button>');
    expect(html).toMatch(/<button type="submit" class="btn primary cs-create" disabled=""/);
    expect(html).toContain('Needs ComfyUI');
    expect(engineWords({ state: 'none' })).toEqual({ text: 'No ComfyUI set up yet', tone: 'warn' });
  });

  it('nothing set up: the model\'s card still has its one press, which sets ComfyUI up and brings the files, and shows ComfyUI\'s own setup while it runs', () => {
    const dir = 'C:\\Users\\x\\Lattice Aspect\\ComfyUI\\ComfyUI_windows_portable';
    const fetch = { recipe: H3.id, setup: { dir, version: 'v0.46.0', bytes: 2_000_000_000 }, files: H3.files.map((f) => ({ name: f.name, role: f.role, folder: f.folder, bytes: f.bytes, source: f.source, dir: `${dir}\\ComfyUI\\models\\${f.folder}`, dirFrom: 'install' as const, create: true })), fetchCount: H3.files.length, fetchBytes: 22_700_000_000 };
    const none = view({ readiness: 'no-comfyui', files: H3.files.map((f) => ({ ...f })), note: undefined, fetch });
    const html = draw({ report: report({ comfy: { state: 'none' }, recipes: [none] }) });
    expect(html).toMatch(/<button type="button" class="btn primary cs-fetch-go">(?:(?!<\/button>).)*Set up and download \(22\.7 GB\)<\/button>/);
    expect(text(html)).toContain(`${H3.model} runs in ComfyUI, a free program this PC does not have ready yet. One click sets it up and downloads everything below.`);
    expect(text(html)).toContain('ComfyUI 0.46.0');
    expect(html).toContain('Needs ComfyUI');
    const job = { id: 'a', recipe: H3.id, recipeName: H3.name, model: H3.model, state: 'running' as const, step: 'setup' as const, setup: { doing: 'Download', receivedBytes: 500_000_000, totalBytes: 2_000_000_000, bytesPerSecond: 50_000_000 }, files: [], receivedBytes: 0, totalBytes: 20_700_000_000, bytesPerSecond: null, startedAt: '2026-12-27T00:00:00Z', by: 'owner' as const };
    const going = draw({ report: report({ comfy: { state: 'none' }, recipes: [none], fetch: job }) });
    expect(text(going)).toContain('Setting up ComfyUI: Download');
    expect(text(going)).toContain('500 MB of 2.00 GB · 50 MB/s · under a minute left');
    expect(going).toContain('aria-valuenow="25"');
    expect(going).toContain('Setting up ComfyUI</span>');
    expect(going).not.toContain('Downloading · 0 %');
  });

  it('ready: the description box, the recipe\'s own controls, the model card, Create dimmed only until there is a description', () => {
    const html = draw();
    expect(html).toContain('aria-label="Describe what you want"');
    expect(html).toContain('placeholder="Describe what you want. The scene, how the camera moves, and what it sounds like."');
    expect(html).toMatch(/role="radio" aria-checked="true" aria-pressed="true">.*Video<\/button>/);
    expect(text(html)).toContain('Length 5 s');
    expect(html).toMatch(/type="range" min="2" max="15" step="1"[^>]*value="5"/);
    expect(text(html)).toMatch(/Wide 16:9 .*Tall 9:16 .*Square 1:1/);
    expect(text(html)).toMatch(/Size 864 × 480 Draft 0.2 MP Standard 0.4 MP Large 0.9 MP/);
    expect(html).toContain('aria-label="Roll a new seed"');
    expect(html).toContain('New each time');
    expect(text(html)).toContain('MiniMax H3 Ready Text to video · A video with its own sound, from a description.');
    expect(text(html)).toContain('Needs a 32 GB graphics card and 64 GB of RAM · 55.9 GB of files');
    expect(html).toContain('href="https://huggingface.co/Comfy-Org/MiniMax-H3" target="_blank" rel="noreferrer">Comfy-Org/MiniMax-H3</a>');
    // its licence is a link, and what it does not allow is on the card before a download
    expect(html).toMatch(/under the <a href="[^"]+" target="_blank" rel="noreferrer">MiniMax-H3 Community License<\/a>, as the publisher/);
    expect(text(html)).toContain(H3.publisher!.terms!);
    expect(text(html)).toContain('ComfyUI 0.42.1 is running on the AMD Radeon AI PRO R9700');
    // an empty description keeps Create dimmed without a warning; with one, Create is on
    expect(html).toMatch(/class="btn primary cs-create" disabled=""/);
    expect(html).not.toContain('Describe what you want first.');
    const filled = draw({ initial: { recipe: H3.id, values: VALUES } });
    expect(filled).toMatch(/<button type="submit" class="btn primary cs-create" title="Ctrl\+Enter">/);
    expect(filled).toContain('>A lighthouse on a basalt cliff at dusk.</textarea>');
    expect(text(filled)).toContain('Size 592 × 336');
    expect(text(filled)).toContain('Your video appears here');
    // Image filters the recipes: with none of that kind listed, it says so and points at the other kind
    expect(text(draw({ initial: { kind: 'image' } }))).toContain('No image model is listed here yet; Video makes videos with sound.');
  });

  it('Image: Z-Image Turbo\'s card, its shape and size choices with the pixels they make, and a picture as the result', () => {
    const { graph: _zg, ...zr } = Z;
    const zview: RecipeView = { recipe: zr, readiness: 'ready', files: Z.files.map((f) => ({ ...f, found: f.name })), missing: [], note: 'As ComfyUI listed its model files at 14:02.', bytes: recipeBytes(Z) };
    const both = report({ recipes: [view(), zview] });
    const html = draw({ report: both, initial: { kind: 'image' } });
    expect(html).toMatch(/role="radio" aria-checked="true" aria-pressed="true">.*Image<\/button>/);
    expect(text(html)).toContain('with Z-Image Turbo');
    expect(html).toContain('accept="image/png,image/jpeg,image/webp"');
    expect(text(html)).toContain('Drop or choose a picture');
    const guidance = 'Describe the finished picture, including its subject and style.';
    const picture = { strength: 0.6, source: { result: '01234567' }, url: '/picture.png' };
    const withPicture = draw({ report: both, initial: { kind: 'image', picture } });
    expect(withPicture).toMatch(/<textarea[^>]+aria-describedby="([^"]+)"[^>]*>.*?<\/textarea><small id="\1"/);
    expect(text(withPicture)).toContain(guidance);
    expect(text(withPicture)).toContain('How much to change · 60%');
    expect(text(withPicture)).toContain('Around 30% gives nearly the same picture. Around 60% keeps the layout and redraws the details.');
    expect(html).not.toContain(guidance);
    expect(draw({ report: both, initial: { kind: 'video', picture } })).not.toContain(guidance);
    expect(text(draw({ report: both }))).not.toContain('Drop or choose a picture');
    expect(text(html)).toContain('Z-Image Turbo Ready Text to image · A picture from a description, in a few seconds.');
    expect(text(html)).toContain(`Needs ${Z.needs!.line} · 20.7 GB of files`);
    expect(html).toContain('href="https://huggingface.co/Comfy-Org/Z-Image-Turbo" target="_blank" rel="noreferrer">Comfy-Org/Z-Image-Turbo</a>');
    expect(text(html)).toContain('under the Apache License 2.0, as the publisher\'s page says.');
    expect(html).toContain('placeholder="Describe what you want. The subject, the setting, the light and the style."');
    expect(text(html)).toMatch(/Shape Square 1:1 Wide 16:9 Tall 9:16/);
    expect(text(html)).toContain('Size 1024 × 1024 Draft 0.5 MP Standard 1 MP Large 2 MP');
    expect(html).not.toContain('type="range"');
    expect(text(html)).toContain('Your picture appears here');
    // the video models are not listed under Image, nor the picture model under Video
    expect(text(html)).not.toContain('MiniMax H3 Ready');
    expect(text(draw({ report: both }))).not.toContain('Z-Image Turbo Ready');
    const zv: StudioValues = { prompt: 'A red fox in fresh snow at sunrise.', shape: 'wide', size: 'large', seed: 7 };
    expect(text(draw({ report: both, initial: { kind: 'image', recipe: Z.id, values: zv } }))).toContain('Size 1936 × 1088');
    const pic = item({ recipe: Z.id, recipeName: Z.name, kind: 'image', prompt: zv.prompt as string, values: zv, shown: shownValues(Z, zv), seconds: 9, files: [{ kind: 'image', filename: 'Z_Image_Turbo_00001_.png', path: 'F:\\C\\ComfyUI\\output\\studio\\Z_Image_Turbo_00001_.png', folder: 'F:\\C\\ComfyUI\\output\\studio', url: '/api/local-media/studio/results/a1b2c3d4/file?i=0' }] });
    const done = draw({ report: report({ recipes: [view(), zview], current: pic, results: [pic] }) });
    expect(done).toContain('<img class="cs-media" src="/api/local-media/studio/results/a1b2c3d4/file?i=0" alt="picture of “A red fox in fresh snow at sunrise.”"');
    expect(text(done)).toContain('Start from this picture');
    expect(text(done)).toContain('Made in 9 s by Z-Image Turbo · text to image');
    expect(text(done)).toMatch(/Shape Wide · 16:9 Size Large Pixels 1936 × 1088/);
  });

  it('not ready: which files are missing, in plain words, and Create waits', () => {
    const lora = H3.files[4]!;
    const html = draw({ onCheck: () => undefined, initial: { recipe: H3.id, values: VALUES }, report: report({ recipes: [view({ readiness: 'missing', missing: [lora.name], files: H3.files.map((f) => (f === lora ? { ...f } : { ...f, found: f.name })) })] }) });
    expect(text(html)).toContain('1 file missing');
    expect(text(html)).toContain('ComfyUI does not have this file yet:');
    expect(html).toContain(`<code title="${lora.name}">${lora.name}</code>`);
    expect(text(html)).toContain('the turbo LoRA, in loras');
    expect(text(html)).toContain('1.96 GB');
    expect(text(html)).toContain('ComfyUI does not have 1 of MiniMax H3\'s files.');
    expect(html).toMatch(/class="btn primary cs-create" disabled=""/);
    expect(html).toContain('Check again');
    // not known yet, before ComfyUI runs: Create starts it and checks then
    const unknown = draw({ initial: { recipe: H3.id, values: VALUES }, report: report({ comfy: { state: 'stopped', newProfile: true }, recipes: [view({ readiness: 'unknown', files: H3.files.map((f) => ({ ...f })), note: 'Lattice Aspect asks ComfyUI which model files it has once it runs: Create starts it first.' })] }) });
    expect(text(unknown)).toContain('Not checked yet');
    expect(text(unknown)).toContain('Create starts ComfyUI for you, with memory-saving options on');
    expect(unknown).toMatch(/<button type="submit" class="btn primary cs-create" title="Ctrl\+Enter">/);
    expect(unknown).not.toContain('Check again');
  });

  it('starting ComfyUI, checking, then running: the time since Create, Cancel, a calm light and never a percentage', () => {
    const starting = draw({ report: report({ comfy: { state: 'starting', profile: 'ComfyUI', port: 8188 }, current: item({ state: 'preparing', phase: 'starting', files: [], startedAt: undefined, endedAt: undefined, seconds: undefined }) }) });
    expect(starting).toContain('<p class="cs-clock" role="timer" aria-label="Time since Create">0:35</p>');
    expect(text(starting)).toContain('Starting ComfyUI…');
    expect(text(starting)).toContain('ComfyUI is starting…');
    expect(starting).toContain('class="cs-aurora"');
    expect(starting).toMatch(/ Cancel<\/button>/);
    expect(starting).toMatch(/class="btn primary cs-create" disabled=""/);
    expect(text(draw({ report: report({ current: item({ state: 'preparing', phase: 'checking', files: [] }) }) }))).toContain('Checking the model files…');
    const running = draw({ report: report({ current: item({ state: 'running', commitWarning: 'Only 1.5 GiB left before the Windows commit limit.', files: [], endedAt: undefined, seconds: undefined }) }) });
    expect(text(running)).toContain('Low Windows commit space');
    expect(running).toContain('<p class="mv-commit-warning tiny" role="note">');
    const tools = readFileSync(path.join(here, '..', '..', 'styles', 'tools.css'), 'utf8');
    expect(tools).toMatch(/\.mv-commit-warning\s*\{\s*color:\s*var\(--warn\);/);
    expect(text(running)).toContain('Only 1.5 GiB left before the Windows commit limit.');
    expect(text(running)).toContain('Creating your video…');
    expect(text(running)).toContain('It does not say how far along it is, so no figure is shown.');
    expect(text(running)).toContain('“A lighthouse on a basalt cliff at dusk.”');
    expect(text(running)).toMatch(/Length 5 s Shape Wide · 16:9 Size Draft Pixels 592 × 336/);
    for (const html of [starting, running]) expect(html).not.toMatch(/<progress|\d+ ?%</);
  });

  it('done: the result large, with Make another, Use these settings again, Show in folder and Remove from the gallery', () => {
    const html = draw({ report: report({ current: item(), results: [item()] }) });
    expect(html).toContain('<video class="cs-media" src="/api/local-media/studio/results/a1b2c3d4/file?i=0" controls="" autoPlay="" muted="" loop="" playsInline="" preload="auto"');
    expect(text(html)).toContain('Made in 60 s by MiniMax H3 · text to video');
    for (const b of ['Make another', 'Use these settings again', 'Show in folder', 'Remove from the gallery']) expect(text(html)).toContain(b);
    // dismissed with Make another: the stage is empty again, the result stays in the gallery
    const again = draw({ report: report({ current: item(), results: [item()] }), dismissed: 'a1b2c3d4' });
    expect(text(again)).toContain('Your video appears here');
    expect(again).toContain('class="cs-tile"');
  });

  it('failed: ComfyUI\'s node error in plain words, its own words kept; cancelled: says so', () => {
    const failed = draw({ report: report({ current: item({ state: 'failed', files: [], failure: 'MiniMaxH3ImageToVideo (node 11) failed: torch.OutOfMemoryError: HIP out of memory. Tried to allocate 2.00 GiB' }) }) });
    expect(text(failed)).toContain('The graphics card ran out of memory.');
    expect(text(failed)).toContain('A shorter length or a smaller size needs less.');
    expect(failed).toContain('<summary>ComfyUI&#x27;s own words</summary>');
    expect(text(failed)).toContain('torch.OutOfMemoryError: HIP out of memory');
    expect(text(failed)).not.toContain('Open Servers');
    const read = draw({ report: report({ current: item({ state: 'failed', files: [], failure: 'SamplerCustomAdvanced (node 19) failed: RuntimeError: hostbuf_file_reader_read failed' }) }) });
    const low = draw({ report: report({ current: item({ state: 'failed', files: [], failure: 'Windows has 2.0 GiB left before its commit limit. Nothing was sent to H3.' }) }) });
    expect(text(low)).toContain('Nothing was sent to H3');
    expect(text(low)).toContain('Use H3 settings for a 32 GiB GPU');
    expect(low).toContain('>Open Servers</button>');
    expect(text(low)).not.toContain('graphics card ran out');
    expect(text(read)).toContain('Reduce overlapping transfers');
    expect(text(read)).toContain('hostbuf_file_reader_read failed');
    expect(read).toContain('>Open Servers</button>');
    expect(text(failed)).toMatch(/Make another .*Use these settings again/);
    const missing = draw({ report: report({ current: item({ state: 'failed', files: [], failure: 'ComfyUI does not have 1 of the files MiniMax H3 needs: x.safetensors (the turbo LoRA, in loras). Nothing was sent.' }) }) });
    expect(text(missing)).toContain('ComfyUI does not have 1 of the files MiniMax H3 needs');
    const cancelled = draw({ report: report({ current: item({ state: 'stopped', files: [], detail: 'Cancelled while ComfyUI was starting. ComfyUI keeps starting, so the next one begins sooner; Stop on the Servers tab ends it.' }) }) });
    expect(text(cancelled)).toContain('Cancelled.');
    expect(text(cancelled)).toContain('ComfyUI keeps starting, so the next one begins sooner');
  });

  it('the gallery: newest first as given, a video\'s first frame, a file that is gone says so', () => {
    const a = item({ id: 'a1a1a1a1', prompt: 'Newest.' }), b = item({ id: 'b2b2b2b2', prompt: 'Older.', files: [{ kind: 'video', filename: 'MiniMax_H3_00002_.mp4', path: 'F:\\x.mp4', missing: 'The file is not there now: it was moved or deleted.' }] });
    const html = draw({ report: report({ results: [a, b] }) });
    expect(text(html)).toContain('Your creations 2 kept, newest first; up to 200');
    expect(html.indexOf('Newest.')).toBeLessThan(html.indexOf('Older.'));
    expect(html).toContain('src="/api/local-media/studio/results/a1b2c3d4/file?i=0#t=0.1"');
    expect(html).toContain('preload="metadata"');
    expect(html).toContain('class="cs-tile is-missing"');
    expect(text(html)).toContain('The file is not there now: it was moved or deleted.');
    expect(text(draw())).toContain('Everything you create is kept here, with its description and settings, until you remove it.');
    // a result opened large: its prompt, model, settings, when it was made and how long it took
    const opened = draw({ report: report({ results: [a, b] }), initialOpen: 'a1a1a1a1' });
    expect(opened).toContain('<dialog class="cs-view" aria-label="A creation, shown large">');
    expect(text(opened)).toMatch(/Model MiniMax H3 · text to video Length 5 s Shape Wide · 16:9 Size Draft Seed 1234 Pixels 592 × 336 Made .* Took 60 s/);
  });

  it('its styles take every colour from the theme', () => {
    const css = readFileSync(path.join(here, '..', 'creative-studio.css'), 'utf8');
    expect(css.length).toBeGreaterThan(5000);
    expect(css.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(\s*\d|hsla?\(/i);
  });
});
