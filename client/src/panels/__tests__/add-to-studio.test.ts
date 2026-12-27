import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ComfyInstall, MediaProfileView, MediaReport } from '@shared/local-media';
import { discoverSettings, type ApiGraph } from '@shared/local-media-generate';
import { recipeBytes, shownValues, type Recipe } from '@shared/local-media-recipes';
import { NOTHING_RAN_TEXT, ownRecipe, type EditorRunView, type EditorRunsReport } from '@shared/local-media-own';
import type { RecipeView, StudioItem, StudioReport } from '@shared/local-media-studio';
import { MINIMAX_H3_T2V as H3 } from '@shared/local-media-recipe-h3';
import { Z_IMAGE_TURBO as Z } from '@shared/local-media-recipe-zimage';
import type { IssueChange } from '../../queries/live';

/**
 * Workflows move from the Advanced Workflow Editor into Creative Studio (2026-11-23; docs/LOCAL-MEDIA.md, "Moving workflows
 * between the modes"), drawn from fixtures: the editor bar's Add to Creative Studio and its sheet in each state, an own
 * workflow's card under Yours with its controls, and a result's Open in the editor. Nothing is fetched and nothing starts.
 */

vi.mock('../../workspaces/dock', () => {
  const main = { ws: () => undefined, open: () => 'p_new', setParams: () => undefined, focus: () => undefined };
  return { dock: { open: main.open, focus: main.focus, setContext: () => undefined, api: undefined }, docks: { main } };
});
vi.mock('../../queries/live', () => ({ subscribeIssues: (_p: string, _fn: (c: IssueChange) => void) => () => undefined }));
vi.mock('../../workspaces/overlays', async (original) => ({ ...(await original<Record<string, unknown>>()), useDragging: () => false }));

import { AddToStudioView, type AddToStudioViewProps } from '../AddToStudio';
import { ADD_HINT, WorkflowEditor, type WorkflowEditorProps } from '../WorkflowEditor';
import { CreativeStudioView, OPEN_EDITOR_HINT, type CreativeStudioViewProps } from '../CreativeStudio';

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const NOW = Date.now();

// ------------------------------------------------------------------------------------------------ the editor's button and sheet

const GIB = 1024 ** 3;
const INSTALL: ComfyInstall = { id: 'a1b2c3d4', kind: 'portable', folder: 'F:\\C', root: 'F:\\C\\ComfyUI_windows_portable', python: 'F:\\C\\python.exe', mainArg: 'ComfyUI\\main.py', pythonSha256: 'a'.repeat(64), mainSha256: 'b'.repeat(64), version: '0.42.1', customNodes: [], modelPaths: [], readAt: new Date().toISOString() };
const PROFILE = { id: 'e5f6a7b8', name: 'ComfyUI', install: INSTALL.id, port: 8188, memory: ['dynamic-vram'] as MediaProfileView['profile']['memory'], manager: true };
const STATS = { at: 'now', version: '0.42.1', device: 'cuda:0 AMD Radeon AI PRO R9700 : native', vramTotal: 32 * GIB, vramFree: 30 * GIB, ramTotal: 64 * GIB, ramFree: 41.9 * GIB };
const live = (more: Partial<MediaProfileView> = {}): MediaReport => ({ installs: [{ install: INSTALL, profiles: ['ComfyUI'] }], profiles: [{ profile: PROFILE, command: { command: INSTALL.python, args: [], env: {}, cwd: INSTALL.root, line: '…' }, state: 'running', since: new Date().toISOString(), pid: 1, url: 'http://127.0.0.1:8188', stats: STATS, ...more }], memoryFloorGiB: 4, guard: { watching: true, everySec: 3 }, knownCards: [], startLimitSec: 300 });
const editor = (props: Partial<WorkflowEditorProps>) => renderToStaticMarkup(createElement(WorkflowEditor, { shown: true, panelId: 'p1', embed: 'frame', report: live(), ...props }));

const run = (more: Partial<EditorRunView> = {}): EditorRunView => ({ promptId: 'a1111111-1111-4111-8111-111111111111', at: NOW - 120_000, nodes: 11, makes: 'image', files: [{ filename: 'Fox_Portrait_00001_.png', subfolder: '', type: 'output', node: '9', kind: 'image' }], name: 'Fox Portrait', thumb: { url: '/api/local-media/editor/runs/a1111111-1111-4111-8111-111111111111/view?profile=e5f6a7b8&i=0', kind: 'image' }, ...more });
const runs = (more: Partial<EditorRunsReport> = {}): EditorRunsReport => ({ profile: PROFILE.id, profileName: 'ComfyUI', runs: [run()], failed: 0, queued: 0, limits: { read: 8, offered: 5 }, ...more });
const sheet = (props: AddToStudioViewProps) => renderToStaticMarkup(createElement(AddToStudioView, props));

describe('the editor\'s Add to Creative Studio', () => {
  it('a button on the bar while ComfyUI runs, with what it does as its hint; pressed, the sheet under the bar; not while it restarts', () => {
    const html = editor({});
    expect(html).toContain(`<button type="button" class="btn sm mv-bar-add" aria-expanded="false" title="${ADD_HINT.replace(/'/g, '&#x27;')}">`);
    expect(text(html)).toContain('Add to Creative Studio');
    expect(html).not.toContain('class="cs-add"');
    const open = editor({ adding: true });
    expect(open).toContain('aria-expanded="true"');
    // the sheet sits between the bar and ComfyUI's page, pushing the page down rather than covering it
    expect(open.indexOf('class="cs-add"')).toBeGreaterThan(open.indexOf('class="mv-bar"'));
    expect(open.indexOf('class="cs-add"')).toBeLessThan(open.indexOf('<iframe'));
    expect(text(open)).toContain('Reading ComfyUI\'s recent runs…');
    const restarting = editor({ adding: true, report: live({ state: 'starting', restarting: true }) });
    expect(restarting).toMatch(/class="btn sm mv-bar-add" aria-expanded="true" disabled=""/);
    expect(restarting).not.toContain('class="cs-add"');
    // with nothing running there is no bar and no button: the one-press card
    expect(editor({ report: live({ state: 'stopped', since: undefined, stats: undefined, url: undefined }) })).not.toContain('mv-bar-add');
  });

  it('with a run: "the workflow you just ran", what it saved, its nodes and when, its picture, a name to change and Add', () => {
    const html = sheet({ report: runs() });
    expect(text(html)).toContain('The workflow you just ran');
    expect(text(html)).toContain('A picture · 11 nodes · ran 2m ago');
    expect(html).toContain('<img class="cs-add-media" src="/api/local-media/editor/runs/a1111111-1111-4111-8111-111111111111/view?profile=e5f6a7b8&amp;i=0" alt="" loading="lazy"/>');
    expect(html).toContain('aria-label="Name" value="Fox Portrait"');
    expect(html).toMatch(/<button type="submit" class="btn primary">.*Add<\/button>/);
    expect(text(html)).toContain('Read from this ComfyUI\'s own history, which holds the runs since it started: the workflow is kept exactly as ComfyUI ran it, with nothing to export or paste.');
    // a single run has no list; several do, the newest pressed; a video shows its first frame; one that ended badly is counted
    expect(html).not.toContain('cs-add-list');
    const video = run({ promptId: 'b2222222-2222-4222-8222-222222222222', makes: 'video', name: 'Shore', nodes: 23, files: [{ filename: 'Shore_00001.mp4', subfolder: 'video', type: 'output', node: '5', kind: 'video' }], thumb: { url: '/v', kind: 'video' } });
    const two = sheet({ report: runs({ runs: [video, run()], failed: 2 }) });
    expect(text(two)).toContain('A video · 23 nodes');
    expect(two).toContain('<video class="cs-add-media" src="/v#t=0.1"');
    expect(two).toMatch(/class="cs-add-row on" aria-pressed="true">.*Shore/);
    expect(text(two)).toMatch(/Recent runs, newest first Shore A video · 23 nodes · ran 2m ago Fox Portrait A picture · 11 nodes/);
    expect(text(two)).toContain('2 runs that ended with an error are not offered.');
    // a run that saves no picture or video says so and cannot be added
    const none = sheet({ report: runs({ runs: [run({ makes: undefined, files: [], thumb: undefined, problem: 'It saves no picture or video, so Creative Studio has nothing to show from it.' })] }) });
    expect(none).toMatch(/<button type="submit" class="btn primary" disabled="">/);
    expect(text(none)).toContain('It saves no picture or video');
    expect(sheet({ report: runs(), busy: true })).toContain('Adding…');
  });

  it('nothing run yet: one sentence; ComfyUI still running one, and runs that ended badly, said; Look again; added: Open in Creative Studio', () => {
    const empty = sheet({ report: runs({ runs: [] }) });
    expect(text(empty)).toContain(NOTHING_RAN_TEXT);
    expect(NOTHING_RAN_TEXT).toBe('Nothing has run in this ComfyUI yet: run the workflow once in the editor, then click Add to Creative Studio.');
    expect(text(empty)).toContain('Look again');
    expect(text(empty)).not.toContain('running a workflow now');
    const busy = sheet({ report: runs({ runs: [], queued: 1, failed: 1 }) });
    expect(text(busy)).toContain('ComfyUI is running a workflow now; press Look again once it finishes.');
    expect(text(busy)).toContain('One run that ended with an error is not offered.');
    // only the app's own runs in ComfyUI's history (a Studio picture): said plainly, and no Studio run is offered
    const studioOnly = sheet({ report: runs({ runs: [], ours: 2 }) });
    expect(text(studioOnly)).toContain('Nothing has run from the editor in this ComfyUI yet: its 2 recent runs came from Creative Studio or Your own workflows, which have them already. Run the workflow once in the editor, then press Look again.');
    expect(text(studioOnly)).not.toContain(NOTHING_RAN_TEXT);
    expect(studioOnly).not.toContain('The workflow you just ran');
    // with a run from the editor beside them, it is the default and the left-out ones are said in the foot
    const beside = sheet({ report: runs({ ours: 1 }) });
    expect(text(beside)).toContain('The workflow you just ran');
    expect(text(beside)).toContain('One run from Creative Studio or Your own workflows is left out: only runs from the editor are offered.');
    expect(text(sheet({ error: 'ComfyUI is not running. Start it on the Servers tab first.' }))).toContain('ComfyUI is not running. Start it on the Servers tab first.');
    const added = sheet({ report: runs(), added: { workflow: 'c3d4e5f6', recipe: 'own-c3d4e5f6', name: 'Fox portrait', makes: 'image' } });
    expect(text(added)).toContain('Added to Creative Studio as Fox portrait , a picture model.');
    expect(text(added)).toContain('Open in Creative Studio');
    expect(text(added)).toContain('Add another run');
  });
});

// ------------------------------------------------------------------------------------------------ the Studio's Yours cards

const PICTURE: ApiGraph = {
  '3': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'stand-in.safetensors' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 384, batch_size: 1 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse at dusk, oil painting', clip: ['4', 1] }, _meta: { title: 'Positive prompt' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] }, _meta: { title: 'Negative prompt' } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'Fox_Portrait', images: ['8', 0] } },
};
const OWN = ownRecipe({ id: 'c3d4e5f6', name: 'Fox portrait', addedAt: new Date(NOW - 3_600_000).toISOString(), graph: PICTURE, exposed: discoverSettings(PICTURE).settings.filter((s) => s.exposed).map((s) => ({ node: s.node, input: s.input })) })!;
const viewOf = (r: Recipe, more: Partial<RecipeView> = {}): RecipeView => { const { graph: _g, ...recipe } = r; return { recipe, readiness: 'ready', files: r.files.map((f) => ({ ...f, found: f.name })), missing: [], note: 'As ComfyUI listed its model files at 14:02.', bytes: recipeBytes(r), ...more }; };
const studio = (more: Partial<StudioReport> = {}): StudioReport => ({ recipes: [viewOf(H3), viewOf(Z), viewOf(OWN)], comfy: { state: 'running', profile: 'ComfyUI', port: 8188 }, results: [], limits: { keep: 200, runLimitMin: 20, pollSec: 1.5 }, ...more });
const draw = (props: Partial<CreativeStudioViewProps> = {}) => renderToStaticMarkup(createElement(CreativeStudioView, { now: NOW, report: studio(), ...props }));

describe('Creative Studio: the owner\'s own workflows', () => {
  it('a card under a quiet "Yours" heading, beside the shipped ones: its name, what it makes, from your ComfyUI workflow', () => {
    const html = draw({ initial: { kind: 'image' } });
    expect(text(html)).toMatch(/Model Z-Image Turbo .* Yours Fox portrait Ready Picture · from your ComfyUI workflow 6 nodes · 7 settings shown · added 1h ago/);
    expect(html).toContain('aria-label="Your picture workflows"');
    expect(html).toContain('class="cs-recipe cs-own-card"');
    // not under Video, which has no own workflow here
    expect(draw({ initial: { kind: 'video' } })).not.toContain('Yours');
  });

  it('picked: its description in the box with its own text, its seed, size and steps as controls, the rest under More settings; Edit settings and Remove', () => {
    const html = draw({ initial: { kind: 'image', recipe: OWN.id } });
    expect(html).toContain('class="cs-recipe cs-own-card on"');
    expect(html).toContain('placeholder="Describe what you want."');
    expect(html).toMatch(/aria-label="Describe what you want"[^>]*>a lighthouse at dusk, oil painting<\/textarea>/);
    expect(text(html)).toContain('with Fox portrait');
    expect(html).toContain('aria-label="Roll a new seed"');
    expect(html).toContain('<span class="cs-ctl-cap">Steps</span><input class="input cs-num-input" type="number" step="1" aria-label="Steps" value="20"/>');
    expect(html).toContain('<span class="cs-ctl-cap">Width</span><input class="input cs-num-input" type="number" step="1" aria-label="Width" value="512"/>');
    expect(html).toMatch(/<details class="cs-more"><summary>.*More settings <small>2<\/small><\/summary>/);
    expect(text(html)).toMatch(/Negative prompt .*File name start/);
    expect(text(html)).toContain('Edit settings');
    expect(text(html)).toContain('Remove');
    expect(html).not.toContain('Published as');
    // with its own text the description is there, so Create is on
    expect(html).toMatch(/<button type="submit" class="btn primary cs-create" title="Ctrl\+Enter">/);
  });

  it('a file ComfyUI no longer has is named on its card and keeps Create from sending', () => {
    const html = draw({ initial: { kind: 'image', recipe: OWN.id }, report: studio({ recipes: [viewOf(H3), viewOf(Z), viewOf(OWN, { readiness: 'missing', missing: ['stand-in.safetensors'], files: OWN.files.map((f) => ({ ...f })) })] }) });
    expect(text(html)).toContain('1 file missing');
    expect(text(html)).toContain('ComfyUI does not have the file it names now: stand-in.safetensors the checkpoint, in checkpoints');
    expect(text(html)).toContain('ComfyUI no longer lists it where the workflow names it');
    expect(html).toMatch(/class="btn primary cs-create" disabled=""/);
  });

  it('a result has Open in the editor, whose hint says the graph is loaded from ComfyUI\'s own history there', () => {
    const values = { '6:text': 'a red fox in snow', '3:seed': 77, '3:steps': 20, '5:width': 512, '5:height': 384, '7:text': 'blurry', '9:filename_prefix': 'Fox_Portrait' };
    const item: StudioItem = { id: 'a1b2c3d4', state: 'done', recipe: OWN.id, recipeName: 'Fox portrait', kind: 'image', prompt: 'a red fox in snow', values, shown: shownValues(OWN, values), requestedAt: new Date(NOW - 60_000).toISOString(), endedAt: new Date(NOW - 50_000).toISOString(), seconds: 6, profileName: 'ComfyUI', files: [{ kind: 'image', filename: 'Fox_Portrait_00002_.png', url: '/api/local-media/studio/results/a1b2c3d4/file?i=0', path: 'F:\\C\\ComfyUI\\output\\Fox_Portrait_00002_.png' }] };
    const html = draw({ report: studio({ current: item, results: [item] }), onEditor: () => undefined });
    expect(text(html)).toContain('Made in 6 s by Fox portrait');
    expect(html).toContain(`title="${OPEN_EDITOR_HINT.replace(/'/g, '&#x27;')}"`);
    expect(OPEN_EDITOR_HINT).toMatch(/^Opens the editor; load the workflow from ComfyUI's own history there/);
    expect(text(html)).toContain('Open in the editor');
    expect(text(html)).toContain('Use these settings again');
    expect(draw({ report: studio({ current: item, results: [item] }) })).not.toContain('Open in the editor');
  });
});
