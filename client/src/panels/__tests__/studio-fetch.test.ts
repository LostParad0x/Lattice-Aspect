import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Z_IMAGE_TURBO as Z } from '@shared/local-media-recipe-zimage';
import { recipeBytes } from '@shared/local-media-recipes';
import { NO_SOURCE_TEXT, type FetchView, type RecipeFetchPlan } from '@shared/local-media-fetch';
import { hereText, type RecipeView, type StudioItem, type StudioReport } from '@shared/local-media-studio';
import { MINIMAX_H3_T2V as H3 } from '@shared/local-media-recipe-h3';
import { CreativeStudioView, openingPick, type CreativeStudioViewProps } from '../CreativeStudio';

/**
 * Creative Studio's Download the missing files (2026-11-23; docs/LOCAL-MEDIA.md, "Download the missing files"), drawn from
 * fixtures: the not-ready model with what one click fetches and its button, a file the person gets, the press refused, the
 * download under way (the file, bytes, speed, Cancel), and how it ended. Nothing is fetched.
 */

const { graph: _graph, ...recipe } = Z;
const T0 = Date.parse('2026-11-23T10:00:00.000Z');
const DIR = 'D:\\AI\\ComfyUI_windows_portable\\ComfyUI\\models';
const plan = (more: Partial<RecipeFetchPlan> = {}): RecipeFetchPlan => ({
  recipe: Z.id, fetchCount: 3, fetchBytes: recipeBytes(Z),
  files: Z.files.map((f) => ({ name: f.name, role: f.role, folder: f.folder, bytes: f.bytes, dir: `${DIR}\\${f.folder}`, dirFrom: 'comfyui' as const, source: f.source })),
  note: 'Where each goes is where ComfyUI itself says it keeps that kind of file.', ...more,
});
const missingView = (more: Partial<RecipeView> = {}): RecipeView => ({ recipe, readiness: 'missing', files: Z.files.map((f) => ({ ...f })), missing: Z.files.map((f) => f.name), note: 'As ComfyUI listed its model files at 10:02.', bytes: recipeBytes(Z), fetch: plan(), ...more });
const job = (more: Partial<FetchView> = {}): FetchView => ({
  id: 'f1f2f3f4', recipe: Z.id, recipeName: Z.name, model: Z.model, state: 'running', step: 'download', current: 1, by: 'owner', startedAt: new Date(T0).toISOString(),
  files: [
    { name: Z.files[0]!.name, folder: 'diffusion_models', dir: `${DIR}\\diffusion_models`, bytes: Z.files[0]!.bytes!, receivedBytes: Z.files[0]!.bytes!, state: 'done', verified: true },
    { name: Z.files[1]!.name, folder: 'text_encoders', dir: `${DIR}\\text_encoders`, bytes: Z.files[1]!.bytes!, receivedBytes: 4_000_000_000, state: 'downloading' },
    { name: Z.files[2]!.name, folder: 'vae', dir: `${DIR}\\vae`, bytes: Z.files[2]!.bytes!, receivedBytes: 0, state: 'waiting' },
  ],
  receivedBytes: Z.files[0]!.bytes! + 4_000_000_000, totalBytes: recipeBytes(Z), bytesPerSecond: 98_000_000, ...more,
});
const report = (v: RecipeView, more: Partial<StudioReport> = {}): StudioReport => ({ recipes: [v], comfy: { state: 'running', profile: 'ComfyUI', port: 8188, line: 'ComfyUI 0.42.1 is running' }, results: [], limits: { keep: 200, runLimitMin: 20, pollSec: 1.5 }, ...more });
const draw = (props: Partial<CreativeStudioViewProps>) => renderToStaticMarkup(createElement(CreativeStudioView, { now: T0, initial: { kind: 'image', recipe: Z.id }, ...props }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/\s+/g, ' ');

describe('Download the missing files: the not-ready model', () => {
  it('lists each missing file with where it goes and its size, one button with the total, and where they come from; Create points at it', () => {
    const html = draw({ report: report(missingView()) });
    const t = text(html);
    expect(t).toContain('3 files missing');
    expect(t).toContain('ComfyUI does not have any of its files yet:');
    expect(t).toMatch(/z_image_turbo_bf16\.safetensors the image model, into models\\diffusion_models 12\.3 GB/);
    expect(html).toContain(`title="${DIR}\\vae"`);
    expect(html).toMatch(/<button type="button" class="btn primary cs-fetch-go"><svg[\s\S]*?<\/svg> Download the missing files \(20\.7 GB\)<\/button>/);
    expect(t).toContain('From Hugging Face (Comfy-Org/Z-Image-Turbo), at the commit the recipe pins; each file is checked against its SHA-256 before it is kept');
    // the stage says what it waits for and where the press is; Create says so too, and waits
    expect(t).toContain('Z-Image Turbo needs its model files first');
    expect(t).toContain('One click downloads them, each checked: Download the missing files (20.7 GB) on its model card.');
    expect(html).toMatch(/<button type="submit" class="btn primary cs-create" disabled=""/);
    expect(t).toContain('Z-Image Turbo needs its model files first: download them on its model card.');
  });

  it('a file with no pinned source: "get this one yourself" with its folder, and the button covers the rest; one whose folder is not known says why', () => {
    const files = plan().files.map((f, i) => (i === 2 ? { ...f, source: undefined, self: NO_SOURCE_TEXT } : f));
    const t = text(draw({ report: report(missingView({ fetch: plan({ files, fetchCount: 2, fetchBytes: recipeBytes(Z) - Z.files[2]!.bytes! }) })) }));
    expect(t).toContain(`${NO_SOURCE_TEXT} ${DIR}\\vae`);
    expect(t).toContain('Download the missing files (20.4 GB)');
    const none = plan({ fetchCount: 0, fetchBytes: 0, files: plan().files.map((f) => ({ ...f, dir: undefined, dirFrom: undefined, self: 'Lattice Aspect could not establish where this ComfyUI keeps its vae files: this install has no models folder of its own.' })) });
    const html = draw({ report: report(missingView({ fetch: none })) });
    expect(html).not.toContain('cs-fetch-go');
    expect(text(html)).toContain('Lattice Aspect could not establish where this ComfyUI keeps its vae files');
  });

  it('before ComfyUI has run: the files not in its own folders; refused presses say why on the card; a part kept from before is said', () => {
    const v = missingView({ readiness: 'unknown', missing: [], fetch: plan({ blocked: 'Creative Studio is downloading MiniMax H3\'s files. One download at a time.', files: plan().files.map((f, i) => (i === 0 ? { ...f, keptBytes: 4_100_000_000 } : f)) }) });
    const html = draw({ report: report(v, { comfy: { state: 'stopped', newProfile: true } }) });
    const t = text(html);
    expect(t).toContain('3 files to get');
    expect(t).toContain('These are not in this ComfyUI\'s own models folders yet:');
    expect(t).toContain('4.10 GB kept from before: the press goes on from there');
    expect(html).toMatch(/class="btn primary cs-fetch-go" disabled=""/);
    expect(t).toContain('Creative Studio is downloading MiniMax H3\'s files. One download at a time.');
    const refused = text(draw({ report: report(missingView()), fetchError: 'Not enough room on D:\\: Z-Image Turbo\'s files need 20.7 GB more, and it has 9.1 GB free (1.07 GB is kept spare). Nothing was downloaded.' }));
    expect(refused).toContain('Not enough room on D:\\');
  });
});

describe('Download the missing files: under way and ended', () => {
  it('under way: the file it is on, a bar, bytes of the total, the speed and the time left, each file\'s state, and Cancel', () => {
    const html = draw({ report: report(missingView(), { fetch: job() }) });
    const t = text(html);
    expect(t).toContain('Downloading · 78 %');
    expect(t).toMatch(/Downloading qwen_3_4b\.safetensors file 2 of 3/);
    expect(html).toContain('role="progressbar" aria-label="Downloaded of Z-Image Turbo&#x27;s files" aria-valuemin="0" aria-valuemax="100" aria-valuenow="79"');
    expect(t).toContain('16.3 GB of 20.7 GB · 98 MB/s · under a minute left');
    expect(t).toMatch(/z_image_turbo_bf16\.safetensors in place, verified .*qwen_3_4b\.safetensors downloading .*ae\.safetensors waiting/);
    expect(html).toContain('cs-fetch-cancel');
    expect(t).toContain('It goes on if you leave this panel.');
    // the stage says it too, with the bytes
    expect(t).toContain('Downloading Z-Image Turbo\'s files…');
    // the button is not offered while it runs
    expect(html).not.toContain('cs-fetch-go');
  });

  it('ended: done once the model is ready (the plan gone), and a stop or a failure in its own words with the button again', () => {
    const ready: RecipeView = { recipe, readiness: 'ready', files: Z.files.map((f) => ({ ...f, found: f.name })), missing: [], note: 'As ComfyUI listed its model files at 10:09.', bytes: recipeBytes(Z) };
    const done = draw({ report: report(ready, { fetch: job({ state: 'done', step: 'end', current: undefined, detail: `All 3 files downloaded and verified into ${DIR}.`, files: job().files.map((f) => ({ ...f, state: 'done' as const, verified: true, receivedBytes: f.bytes })) }) }) });
    expect(text(done)).toContain(`All 3 files downloaded and verified into ${DIR}.`);
    expect(text(done)).toContain('Ready');
    expect(done).not.toContain('cs-fetch-go');
    const stopped = draw({ report: report(missingView(), { fetch: job({ state: 'cancelled', step: 'end', detail: 'Cancelled. The 4 GB of qwen_3_4b.safetensors downloaded so far is kept: Click Download the missing files again to go on from there.' }) }) });
    expect(text(stopped)).toContain('Cancelled. The 4 GB of qwen_3_4b.safetensors downloaded so far is kept');
    expect(stopped).toContain('cs-fetch-go');
    const failed = draw({ report: report(missingView(), { fetch: job({ state: 'failed', step: 'end', detail: 'ae.safetensors: The checksum does not match.' }) }) });
    expect(failed).toContain('class="cs-fetch-end t-bad"');
  });
});

describe('a running download shows wherever the Studio is open, and the Studio opens on it (2026-11-23)', () => {
  const { graph: _h3graph, ...h3 } = H3;
  const h3View: RecipeView = { recipe: h3, readiness: 'ready', files: H3.files.map((f) => ({ ...f })), missing: [], bytes: recipeBytes(H3) };
  const both = (more: Partial<StudioReport> = {}) => report(missingView(), { recipes: [h3View, missingView()], ...more });
  const item = (recipe: string, at: number): StudioItem => ({ id: `r${at}`, recipe, recipeName: recipe, kind: recipe === Z.id ? 'image' : 'video', state: 'done', prompt: 'x', values: {}, files: [], requestedAt: new Date(at).toISOString() }) as unknown as StudioItem;

  it('on Video (MiniMax H3), Z-Image Turbo\'s download is one line: its name, how far, the speed, a button that shows it, and Cancel', () => {
    const html = draw({ report: both({ fetch: job() }), initial: { kind: 'video', recipe: H3.id } });
    const line = html.slice(html.indexOf('class="cs-fetch-line"'), html.indexOf('class="cs-compose"'));
    expect(line).toContain('aria-label="Downloading Z-Image Turbo&#x27;s files"');
    expect(text(line)).toMatch(/Downloading Z-Image Turbo 's files · 78 % · 16\.3 GB of 20\.7 GB · 98 MB\/s/);
    expect(line).toContain('title="Show Z-Image Turbo, whose card shows each file"');
    expect(line).toMatch(/role="progressbar" aria-label="Downloaded of Z-Image Turbo&#x27;s files" aria-valuemin="0" aria-valuemax="100" aria-valuenow="79"/);
    expect(text(line)).toContain('Cancel');
    // on its own recipe the card and the stage show it, so no line; nor once it has ended
    expect(draw({ report: both({ fetch: job() }), initial: { kind: 'image', recipe: Z.id } })).not.toContain('cs-fetch-line');
    expect(draw({ report: both({ fetch: job({ state: 'done', step: 'end' }) }), initial: { kind: 'video', recipe: H3.id } })).not.toContain('cs-fetch-line');
  });

  it('opens on the recipe downloading, else the one used last (the newest of the last Create and the last download), else as before', () => {
    expect(openingPick(both({ fetch: job() }))).toEqual({ kind: 'image', recipe: Z.id });
    expect(openingPick(both())).toBeUndefined();
    expect(openingPick(both({ results: [item(Z.id, T0)] }))).toEqual({ kind: 'image', recipe: Z.id });
    expect(openingPick(both({ results: [item(H3.id, T0 + 60_000)], fetch: job({ state: 'done', step: 'end', endedAt: new Date(T0).toISOString() }) }))).toEqual({ kind: 'video', recipe: H3.id });
    expect(openingPick(both({ results: [item(H3.id, T0 - 60_000)], fetch: job({ state: 'done', step: 'end', endedAt: new Date(T0).toISOString() }) }))).toEqual({ kind: 'image', recipe: Z.id });
    // drawn with nothing set on this page: Image with Z-Image Turbo picked, its progress on its card
    const html = renderToStaticMarkup(createElement(CreativeStudioView, { now: T0, report: both({ fetch: job() }) }));
    expect(html).toMatch(/role="radio" aria-checked="true" aria-pressed="true"><svg[^]*?<\/svg> Image<\/button>/);
    expect(html).toContain('aria-label="Downloading the missing files"');
    expect(html).not.toContain('cs-fetch-line');
  });

  it('after the download, before ComfyUI has run: "Files here, verified" and its sentence, never "Not checked yet"; Create stays as it is', () => {
    const verified: RecipeView = { ...missingView({ readiness: 'unknown', missing: [], fetch: undefined }), here: 'verified', note: hereText('verified') };
    const html = draw({ report: report(verified, { comfy: { state: 'stopped', newProfile: true }, fetch: job({ state: 'done', step: 'end', detail: 'All 3 files downloaded and verified.' }) }) });
    expect(text(html)).toContain('Files here, verified');
    expect(text(html)).not.toContain('Not checked yet');
    expect(text(html)).toContain('Its files are here and verified; ComfyUI checks them when it first runs, and Create starts it.');
    expect(html).toMatch(/cs-pill t-ok/);
    expect(html).toMatch(/<button type="submit" class="btn primary cs-create" disabled=""/); // no description yet: dimmed as before
    const described = draw({ report: report(verified, { comfy: { state: 'stopped', newProfile: true } }), initial: { kind: 'image', recipe: Z.id, values: { prompt: 'a fox' } } });
    expect(described).not.toMatch(/class="btn primary cs-create" disabled=""/);
    expect(text(draw({ report: report({ ...verified, here: 'here', note: hereText('here') }, { comfy: { state: 'stopped', newProfile: true } }) }))).toContain('Files here');
  });
});
