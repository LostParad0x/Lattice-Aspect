import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MINIMAX_H3_T2V as H3 } from '@shared/local-media-recipe-h3';
import { Z_IMAGE_TURBO as Z } from '@shared/local-media-recipe-zimage';
import { recipeBytes, shownValues, type StudioValues } from '@shared/local-media-recipes';
import type { RecipeView, StudioItem, StudioReport } from '@shared/local-media-studio';
import { CreativeStudioView, type CreativeStudioViewProps } from '../CreativeStudio';
import { ResultFace } from '../StudioResultParts';

/**
 * Creative Studio's result parts (Phase 2, component 2, WP4, 2026-11-25): Media, Shown, clip, quote and the done stage's face
 * moved to StudioResultParts.tsx so the conversation card can draw the same thing. The Studio must draw exactly as before:
 * its stage (done, video, missing file, picture, picture to picture, working, ended) and its gallery tiles, rendered here,
 * are compared byte for byte with the markup the Studio drew before the move (studio-parts.markup.json, written from the
 * code at 3c7576ca with AOS_WRITE_STUDIO_MARKUP=1 and never by hand). Re-recorded 2026-11-26 from main's own Studio at
 * 2019ee6b (its CreativeStudio.tsx put in place for the recording, then this branch's merged one put back), when main changed
 * how a picture is drawn: the merged Studio, with the parts moved out, matches main's byte for byte. Recorded again 2026-12-26: the
 * licence in the publisher's line became a link, with where it does not apply; nothing else moved.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = path.join(here, 'studio-parts.markup.json');
const T0 = Date.parse('2026-11-22T14:00:00.000Z');
const strip = <T extends { graph?: unknown }>(r: T) => { const { graph: _graph, ...rest } = r; return rest; };
const view = (r: typeof H3 | typeof Z, more: Partial<RecipeView> = {}): RecipeView => ({ recipe: strip(r) as RecipeView['recipe'], readiness: 'ready', files: r.files.map((f) => ({ ...f, found: f.name })), missing: [], note: 'As ComfyUI listed its model files at 14:02.', bytes: recipeBytes(r), ...more });
const report = (more: Partial<StudioReport> = {}): StudioReport => ({ recipes: [view(H3), view(Z)], comfy: { state: 'running', profile: 'ComfyUI', port: 8188, line: 'ComfyUI 0.42.1 is running on the AMD Radeon AI PRO R9700' }, results: [], limits: { keep: 200, runLimitMin: 20, pollSec: 1.5 }, ...more });
const VALUES: StudioValues = { prompt: 'A lighthouse on a basalt cliff at dusk, waves breaking on the rocks below, long exposure, and a description long enough that it is cut short in the gallery tile and in the label of its media element.', seconds: 5, shape: 'wide', size: 'draft', seed: 1234 };
const ZV: StudioValues = { prompt: 'A red fox in fresh snow at sunrise.', shape: 'wide', size: 'large', seed: 7 };
const video = (more: Partial<StudioItem> = {}): StudioItem => ({ id: 'a1b2c3d4', state: 'done', recipe: H3.id, recipeName: H3.name, kind: 'video', prompt: VALUES.prompt as string, values: VALUES, shown: shownValues(H3, VALUES), requestedAt: new Date(T0).toISOString(), startedAt: new Date(T0 + 12_000).toISOString(), endedAt: new Date(T0 + 72_000).toISOString(), seconds: 60, profileName: 'ComfyUI', files: [{ kind: 'video', filename: 'MiniMax_H3_00001_.mp4', path: 'F:\\C\\ComfyUI\\output\\studio\\MiniMax_H3_00001_.mp4', folder: 'F:\\C\\ComfyUI\\output\\studio', url: '/api/local-media/studio/results/a1b2c3d4/file?i=0' }], ...more });
const picture = (more: Partial<StudioItem> = {}): StudioItem => video({ id: 'b2c3d4e5', recipe: Z.id, recipeName: Z.name, kind: 'image', prompt: ZV.prompt as string, values: ZV, shown: shownValues(Z, ZV), seconds: 9, files: [{ kind: 'image', filename: 'Z_Image_Turbo_00001_.png', path: 'F:\\C\\ComfyUI\\output\\studio\\Z_Image_Turbo_00001_.png', folder: 'F:\\C\\ComfyUI\\output\\studio', url: '/api/local-media/studio/results/b2c3d4e5/file?i=0' }], ...more });
const missing = video({ id: 'c3d4e5f6', files: [{ kind: 'video', filename: 'MiniMax_H3_00002_.mp4', path: 'F:\\C\\ComfyUI\\output\\studio\\MiniMax_H3_00002_.mp4', folder: 'F:\\C\\ComfyUI\\output\\studio', missing: 'This file is no longer in its folder.' }] });
const fromPicture = picture({ id: 'd4e5f6a7', picture: { strength: 0.6, url: '/api/local-media/studio/results/d4e5f6a7/picture' } });
const own = video({ id: 'e5f6a7b8', prompt: '', recipeName: 'My own workflow' });
const running = video({ id: 'f6a7b8c9', state: 'running', endedAt: undefined, seconds: undefined, files: [] });
const failed = video({ id: 'a7b8c9d0', state: 'failed', endedAt: new Date(T0 + 30_000).toISOString(), seconds: undefined, files: [], failure: 'ComfyUI refused the workflow: out of memory' } as Partial<StudioItem>);

const draw = (props: Partial<CreativeStudioViewProps>) => renderToStaticMarkup(createElement(CreativeStudioView, { now: T0 + 35_000, report: report(), ...props }));
/** Every state this package must leave as it was, by name. */
function states(): Record<string, string> {
  return {
    'done video': draw({ report: report({ current: video(), results: [video()] }) }),
    'done missing file': draw({ report: report({ current: missing, results: [missing] }) }),
    'done picture': draw({ report: report({ current: picture(), results: [picture()] }), initial: { kind: 'image', recipe: Z.id, values: ZV } }),
    'done picture to picture': draw({ report: report({ current: fromPicture, results: [fromPicture] }), initial: { kind: 'image', recipe: Z.id, values: ZV } }),
    'done own workflow': draw({ report: report({ current: own, results: [own] }) }),
    running: draw({ report: report({ current: running, results: [] }) }),
    failed: draw({ report: report({ current: failed, results: [] }) }),
    'gallery tiles': draw({ report: report({ results: [video(), picture(), missing, fromPicture, own] }), dismissed: 'none' }),
  };
}

beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T0 + 120_000); });
afterAll(() => { vi.useRealTimers(); });

describe('Creative Studio draws exactly as it did before its result parts moved', () => {
  it('every stage and the gallery tiles, byte for byte', () => {
    const now = states();
    if (process.env.AOS_WRITE_STUDIO_MARKUP === '1') fs.writeFileSync(GOLDEN, `${JSON.stringify(now, null, 1)}\n`);
    const before = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, string>;
    expect(Object.keys(now)).toEqual(Object.keys(before));
    for (const [name, html] of Object.entries(now)) expect(html, name).toBe(before[name]);
    // the states are what they say: each draws the part it is here for
    expect(now['done video']).toContain('<video class="cs-media"');
    expect(now['done missing file']).toContain('cs-media cs-missing');
    expect(now['done picture']).toContain('<img class="cs-media"');
    expect(now['gallery tiles']).toContain('class="cs-tile');
    expect(now['done own workflow']).toContain('My own workflow');
  });
});

describe('the result face, from plain props', () => {
  it('holds no hook and calls nothing: called as a plain function it gives the stage\'s media and information, with the actions passed in', () => {
    // a component with a hook throws when it is called outside a render; this one is called directly
    const element = ResultFace({ item: picture(), children: createElement('div', { className: 'card-actions' }, 'Variations') });
    const html = renderToStaticMarkup(element);
    expect(html.startsWith('<img class="cs-media" src="/api/local-media/studio/results/b2c3d4e5/file?i=0"')).toBe(true);
    expect(html).toContain('<div class="cs-done-info"><p class="cs-quote">“A red fox in fresh snow at sunrise.”</p><ul class="cs-shown" aria-label="Settings used">');
    expect(html).toContain('<p class="cs-made">Made in 9 s by Z-Image Turbo · text to image · ');
    expect(html.endsWith('<div class="card-actions">Variations</div></div>')).toBe(true);
    // the same face the Studio's done stage draws, inside its own frame
    const stage = states()['done picture'];
    expect(stage).toContain(`<div class="cs-stage cs-done" aria-label="Result">${html.replace(/<div class="card-actions">Variations<\/div><\/div>$/, '')}`);
    // a file that is gone is said, not broken
    expect(renderToStaticMarkup(ResultFace({ item: missing }))).toContain('<span>This file is no longer in its folder.</span>');
  });
});
