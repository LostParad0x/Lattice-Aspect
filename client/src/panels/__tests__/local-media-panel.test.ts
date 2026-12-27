import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Clapperboard } from 'lucide-react';
import { moduleStates } from '@shared/modules';
import type { ComfyInstall, MediaProfileView, MediaReport } from '@shared/local-media';
import { MANAGER_PACKAGE_WHY, newProfileManager } from '@shared/local-media';
import type { GenerateReport, MediaRunView, MediaWorkflowView, WorkflowSetting } from '@shared/local-media-generate';
import type { IssueChange } from '../../queries/live';

/**
 * Image and video (cockpit plan M1, 2026-11-22; docs/LOCAL-MEDIA.md): its own panel type and navigation entry after Local
 * models, belonging to the local-media module, and the panel's states drawn from fixtures. Nothing is fetched and nothing
 * starts: every panel the navigation would open is recorded.
 */

const h = vi.hoisted(() => ({ opened: [] as Array<[string, Record<string, unknown>, Record<string, unknown> | undefined]> }));
vi.mock('../../workspaces/dock', () => {
  const main = { ws: () => undefined, open: (type: string, params: Record<string, unknown>, opts?: Record<string, unknown>) => { h.opened.push([type, params, opts]); return 'p_new'; }, setParams: () => undefined, focus: () => undefined };
  return { dock: { open: main.open, focus: main.focus, setContext: () => undefined, api: undefined }, docks: { main } };
});
vi.mock('../../queries/live', () => ({ subscribeIssues: (_p: string, _fn: (c: IssueChange) => void) => () => undefined }));

import { setModules, whereModuleOn } from '../../modules';
import { offeredPanelTypes, panelModuleOff, panelType, PANEL_TYPES } from '../registry';
import { FRAME_PLACES, LOCAL_MEDIA_PLACE } from '../../workspaces/NavRail';
import { LocalMediaView, MediaProfileForm, type LocalMediaViewProps } from '../LocalMedia';
import { EXPORT_HINT, NO_SERVER_TEXT, PICTURES_LATER, WorkflowSettings } from '../LocalMediaGenerate';
import { MEDIA_MODES, SETUP_TABS } from '../media-modes';
import ImageVideoPanel from '../ImageVideoPanel';

const here = path.dirname(fileURLToPath(import.meta.url));
const GIB = 1024 ** 3;
const off = () => setModules(moduleStates({ 'local-media': false }));
beforeEach(() => { h.opened.length = 0; });
afterEach(() => setModules(undefined));

const INSTALL: ComfyInstall = {
  id: 'a1b2c3d4', kind: 'portable', folder: 'F:\\Local AI\\Comfy AMD', root: 'F:\\Local AI\\Comfy AMD\\ComfyUI_windows_portable_amd', python: 'F:\\Local AI\\Comfy AMD\\ComfyUI_windows_portable_amd\\python_embeded\\python.exe',
  mainArg: 'ComfyUI\\main.py', pythonSha256: 'a'.repeat(64), mainSha256: 'b'.repeat(64), version: '0.42.1', customNodes: ['comfyui-manager', 'ComfyUI-VideoHelperSuite'],
  modelPaths: [{ section: 'comfyui', basePath: 'F:/Local AI/models/' }], readAt: new Date().toISOString(),
};
const PROFILE = { id: 'e5f6a7b8', name: 'ComfyUI AMD', install: INSTALL.id, port: 8197, card: 'R9700', memory: ['dynamic-vram', 'fast-disk'] as MediaProfileView['profile']['memory'] };
const LINE = `PYTHONUTF8=1 PYTHONIOENCODING=utf-8 "${INSTALL.python}" -s ComfyUI\\main.py --windows-standalone-build --listen 127.0.0.1 --port 8197 --disable-auto-launch --enable-dynamic-vram --fast-disk`;
const view = (more: Partial<MediaProfileView> = {}): MediaProfileView => ({ profile: PROFILE, installLabel: `ComfyUI 0.42.1, portable, in ${INSTALL.root}`, command: { command: INSTALL.python, args: [], env: {}, cwd: INSTALL.root, line: LINE }, state: 'stopped', ...more });
const report = (more: Partial<MediaReport> = {}): MediaReport => ({ installs: [{ install: INSTALL, profiles: ['ComfyUI AMD'] }], profiles: [view()], memoryFloorGiB: 4, guard: { watching: false, everySec: 3 }, knownCards: ['R9700'], startLimitSec: 300, ...more });
/** Setup's tabs (the ComfyUI and Servers tabs sit behind the Setup door since the two modes, 2026-11-22): drawn with it open. */
const draw = (props: LocalMediaViewProps) => renderToStaticMarkup(createElement(LocalMediaView, { door: true, ...props }));

describe('the Image and video panel type and its place', () => {
  it('is registered under Work with its icon, one per workspace, pinned, belonging to the Image and video module; its parameter is the tab', () => {
    const def = panelType('local-media')!;
    expect(def).toMatchObject({ type: 'local-media', title: 'Image and video', category: 'Work', module: 'local-media', multiplicity: 'directory', contexts: ['pinned'], defaultContext: 'pinned' });
    expect(def.icon).toBe(Clapperboard);
    expect(def.description).toMatch(/Opening it starts nothing/);
    expect(offeredPanelTypes().map((t) => t.type)).toContain('local-media');
    for (const t of ['comfyui', 'servers', 'generate']) expect(def.parse({ mediaTab: t })).toEqual({ mediaTab: t });
    expect(def.parse({ mediaTab: 'gallery', x: 1 })).toEqual({});
    off();
    expect(offeredPanelTypes().map((t) => t.type)).not.toContain('local-media');
    expect(PANEL_TYPES.map((t) => t.type)).toContain('local-media');
    expect(panelModuleOff('local-media', { mediaTab: 'servers' })).toBe('local-media');
  });

  it('stands in the navigation after Local models and before Files, opens the panel as its neighbours do, and is hidden with the module off', () => {
    const ids = FRAME_PLACES.map((p) => p.id);
    expect(ids.indexOf('local-media')).toBe(ids.indexOf('local-models') + 1);
    expect(ids.indexOf('files')).toBe(ids.indexOf('local-media') + 1);
    expect(LOCAL_MEDIA_PLACE).toMatchObject({ label: 'Image and video', module: 'local-media', icon: Clapperboard });
    expect([LOCAL_MEDIA_PLACE.match('local-media'), LOCAL_MEDIA_PLACE.match('media')]).toEqual([true, false]);
    LOCAL_MEDIA_PLACE.open(undefined, false);
    LOCAL_MEDIA_PLACE.open(undefined, true);
    expect(h.opened).toEqual([['local-media', {}, {}], ['local-media', {}, { another: true }]]);
    off();
    expect(whereModuleOn(FRAME_PLACES).map((p) => p.id)).not.toContain('local-media');
  });

  it('the panel draws the section in the mode its parameter names, and choosing a mode or a Setup tab sets that parameter only', () => {
    const panel = (params: Record<string, unknown>) => renderToStaticMarkup(createElement(ImageVideoPanel, { panelId: 'p1', params, setParams: () => undefined, context: { mode: 'pinned' } as never, visible: false, active: false, setTitle: () => undefined, popout: false }));
    const html = panel({ mediaTab: 'servers' });
    expect(html.startsWith('<div class="sw-fill lm-panel"><section class="lm mv" aria-label="Image and video"><header class="lm-head mv-head">')).toBe(true);
    // a workspace saved with a tab opens Creative Studio, with Setup closed; the Studio reads its own report
    expect(html).toMatch(/aria-selected="true" aria-pressed="true">Creative Studio</);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Opening Creative Studio…');
    const editor = panel({ mediaMode: 'editor' });
    expect(editor).toMatch(/aria-selected="true" aria-pressed="true">Advanced Workflow Editor</);
    expect(editor).toContain('Reading ComfyUI on this PC…');
    const src = readFileSync(path.join(here, '..', 'ImageVideoPanel.tsx'), 'utf8');
    expect(src).toContain('onMode={(m) => setParams({ mediaMode: m })}');
    expect(src).toContain('onTab={(t) => setParams({ mediaTab: t })}');
    expect(src).toContain('onEditorProfile={(id) => setParams({ editorProfile: id })}');
    // Open ComfyUI: an isolated Browser panel, as a link in Notes opens one
    expect(src).toContain("dock.open('browser', { url, trusted: true }, { another: true, from: panelId })");
  });
});

describe('the panel\'s states', () => {
  it('reading, failed to read, and the empty states saying the first step', () => {
    expect(draw({})).toContain('Reading ComfyUI on this PC…');
    expect(draw({ error: 'boom' })).toContain('<p class="sy-bad" role="alert">Image and video could not be read: boom</p>');
    const empty = report({ installs: [], profiles: [] });
    const first = draw({ report: empty, tab: 'comfyui' });
    expect(first).toContain('No ComfyUI added yet. Add the folder your portable build or manual install is in, below.');
    expect(first).toContain('aria-label="Add a ComfyUI folder"');
    expect(first).toContain('reading files only: nothing is run');
    expect(draw({ report: empty, tab: 'servers' })).toMatch(/Add ComfyUI on the .*ComfyUI tab.* first; a profile then starts it on this PC\./);
    expect(draw({ report: report({ profiles: [] }), tab: 'servers' })).toContain('No profile yet. Add one to start ComfyUI on this PC with the memory options you choose.');
  });

  it('an install with its version, custom nodes, model paths and what uses it', () => {
    const html = draw({ report: report(), tab: 'comfyui' });
    expect(html).toContain('<b>ComfyUI 0.42.1</b>');
    expect(html).toContain('portable build');
    expect(html).toContain('2: comfyui-manager, ComfyUI-VideoHelperSuite');
    expect(html).toContain('comfyui: <code class="sy-path">F:/Local AI/models/</code>');
    expect(html).toContain('<dt>Profiles</dt><dd>ComfyUI AMD</dd>');
    expect(html).toMatch(/>Read again</);
    // in use: Remove waits until its profiles are gone
    expect(html).toMatch(/disabled="" title="Remove the profiles that use it first\.">Remove</);
    expect(draw({ report: report({ installs: [{ install: INSTALL, profiles: [], problem: 'F:\\x is not there now.' }] }), tab: 'comfyui' })).toContain('<p class="sy-warn tiny">F:\\x is not there now.</p>');
  });

  it('a stopped profile shows its full command and Start; a running one its health, Open ComfyUI with its address and Stop', () => {
    const stopped = draw({ report: report(), tab: 'servers' });
    expect(stopped).toContain('· 127.0.0.1:8197 · on the R9700');
    expect(stopped).toContain(`<p class="lp-cmd tiny">Command: <code class="sy-path">${LINE.replace(/"/g, '&quot;')}</code></p>`);
    expect(stopped).toMatch(/>Start</);
    expect(stopped).not.toMatch(/>Stop</);
    expect(stopped.replace(/<[^>]+>/g, '')).toContain('Make pictures and videos in Creative Studio, which starts ComfyUI itself, or work in its complete node graph in the Advanced Workflow Editor; run a workflow you exported under Your own workflows. Open ComfyUI shows its own page in a Browser panel.');
    expect(stopped).toContain('<button type="button" class="ide-link">Creative Studio</button>');
    expect(stopped).toContain('<button type="button" class="ide-link">Advanced Workflow Editor</button>');
    expect(stopped).toContain('<button type="button" class="ide-link">Your own workflows</button>');
    expect(stopped).toContain('waits up to 5 minutes for ComfyUI to answer');
    const running = draw({ report: report({ profiles: [view({ state: 'running', commitWarning: 'Only 2.0 GiB left before the Windows commit limit.', since: new Date().toISOString(), pid: 4242, url: 'http://127.0.0.1:8197', stats: { at: 'now', version: '0.42.1', device: 'cuda:0 AMD Radeon AI PRO R9700 : native', vramTotal: 32 * GIB, vramFree: 30 * GIB, ramTotal: 64 * GIB, ramFree: 41.9 * GIB }, lines: ['To see the GUI go to: http://127.0.0.1:8197'] })], guard: { watching: true, everySec: 3, lastAvailableBytes: 41.9 * GIB } }), tab: 'servers' });
    expect(running).toMatch(/class="sy-ok" role="status">running since .*\(PID 4242\)</);
    expect(running).toContain('ComfyUI 0.42.1 · cuda:0 AMD Radeon AI PRO R9700 : native · VRAM 30.0 GiB free of 32.0 GiB · RAM 41.9 GiB free of 64.0 GiB');
    expect(running).toMatch(/>Open ComfyUI<\/button> <span class="faint">at http:\/\/127\.0\.0\.1:8197<\/span>/);
    expect(running).toMatch(/>Stop</);
    expect(running).not.toMatch(/>Start</);
    expect(running).not.toMatch(/>Edit</);
    expect(running).toContain('<details class="mv-log"><summary');
    expect(running).toContain('Only 2.0 GiB left before the Windows commit limit.');
    expect(running).toContain('Watching now: 41.9 GiB available at the last reading.');
  });

  it('a failed start opens its log; a memory guard stop says why on the profile', () => {
    const failed = draw({ report: report({ profiles: [view({ state: 'failed', detail: 'ComfyUI AMD ended with exit code 1 before it answered /system_stats on 127.0.0.1:8197.', lines: ['Traceback (most recent call last):', 'ModuleNotFoundError: torch'] })] }), tab: 'servers' });
    expect(failed).toContain('<details class="mv-log" open="">');
    expect(failed).toContain('ModuleNotFoundError: torch');
    expect(failed).toContain('<p class="sy-bad tiny">ComfyUI AMD ended with exit code 1');
    const guarded = draw({ report: report({ profiles: [view({ state: 'failed', detail: 'the same sentence', guardStop: { at: '2026-11-22T14:02:00.000Z', availableBytes: 0.1 * GIB, floorBytes: 4 * GIB, confirmed: true } })] }), tab: 'servers' });
    expect(guarded).toMatch(/<p class="sy-warn tiny" role="note">The memory guard ended ComfyUI AMD at .*: the PC had 0\.1 GiB of RAM available, under the 4\.0 GiB floor, at 2 readings in a row\.<\/p>/);
    expect(guarded).not.toContain('the same sentence');
    expect(guarded).toContain('Not watching: no ComfyUI that Lattice Aspect started is running.');
  });

  it('a new profile starts with dynamic VRAM, disk offload and no pinned memory ticked, says why, offers only the fixed options and shows the command', () => {
    const html = renderToStaticMarkup(createElement(MediaProfileForm, { report: report(), onSave: async () => undefined, onCancel: () => undefined }));
    expect(html).toContain('value="8188"');
    expect(html).toContain('Use H3 settings for a 32 GiB GPU');
    expect(html).toContain('Extra VRAM headroom (GiB)');
    expect(html).toContain('<input type="checkbox"/> Stop this profile when Windows commit space is low');
    const edited = renderToStaticMarkup(createElement(MediaProfileForm, { report: report(), initial: { ...PROFILE, stopOnLowCommit: true }, onSave: async () => undefined, onCancel: () => undefined }));
    expect(edited).toContain('<input type="checkbox" checked=""/> Stop this profile when Windows commit space is low');
    expect(html).toContain('30 GiB of extra VRAM headroom');
    expect(html).not.toContain('--vram-headroom 26');
    expect(html).not.toContain('--vram-headroom 30');
    expect(html).toMatch(/<input type="checkbox" checked=""\/> Dynamic VRAM <span class="lp-flag faint">--enable-dynamic-vram<\/span>/);
    expect(html).toMatch(/<input type="checkbox" checked=""\/> Disk offload <span class="lp-flag faint">--fast-disk<\/span>/);
    for (const f of ['--lowvram', '--novram', '--cache-none', '--disable-async-offload']) expect(html).toMatch(new RegExp(`<input type="checkbox"/> [^<]+ <span class="lp-flag faint">${f}</span>`));
    expect(html).toContain('Dynamic VRAM, disk offload and no pinned memory start ticked because');
    expect(html).toContain('It listens on 127.0.0.1 only.');
    expect(html).toContain('--listen 127.0.0.1 --port 8188 --disable-auto-launch --enable-dynamic-vram --fast-disk --disable-pinned-memory --enable-manager');
    // ComfyUI-Manager (2026-11-22): ticked for a new profile, its flag shown, and why
    expect(html).toMatch(/<input type="checkbox" checked=""\/> ComfyUI-Manager <span class="lp-flag faint">--enable-manager<\/span>/);
    expect(html).toContain('ComfyUI-Manager installs and updates custom nodes from ComfyUI&#x27;s own page');
    expect(html).not.toMatch(/Extra arguments|textarea/);
    expect(html).toContain('<option value="R9700"></option>');
    // an existing profile keeps its own options (a profile saved before the Manager reads as off) and does not repeat the why
    const edit = renderToStaticMarkup(createElement(MediaProfileForm, { report: report(), initial: { ...PROFILE, memory: ['lowvram'] }, onSave: async () => undefined, onCancel: () => undefined }));
    expect(edit).toMatch(/<input type="checkbox" checked=""\/> Low VRAM/);
    expect(edit).toMatch(/<input type="checkbox"\/> ComfyUI-Manager/);
    expect(edit).toContain('--disable-auto-launch --lowvram</code>');
    expect(edit).not.toContain('start ticked because');
  });

  it('ComfyUI-Manager starts ticked only when the install has its package (2026-11-23: a fresh v0.46.0 build has none); said, and nothing installed', () => {
    const without = report({ installs: [{ install: INSTALL, profiles: [], managerPackage: false }] });
    const html = renderToStaticMarkup(createElement(MediaProfileForm, { report: without, onSave: async () => undefined, onCancel: () => undefined }));
    expect(html).toMatch(/<input type="checkbox"\/> ComfyUI-Manager <span class="lp-flag faint">--enable-manager<\/span>/);
    expect(html).toContain('--disable-auto-launch --enable-dynamic-vram --fast-disk --disable-pinned-memory</code>');
    expect(html).toContain(MANAGER_PACKAGE_WHY.replace(/'/g, '&#x27;'));
    expect(MANAGER_PACKAGE_WHY).toContain('Lattice Aspect installs nothing');
    const withIt = renderToStaticMarkup(createElement(MediaProfileForm, { report: report({ installs: [{ install: INSTALL, profiles: [], managerPackage: true }] }), onSave: async () => undefined, onCancel: () => undefined }));
    expect(withIt).toMatch(/<input type="checkbox" checked=""\/> ComfyUI-Manager/);
    expect(withIt).not.toContain('has no ComfyUI-Manager package');
    expect([newProfileManager({ managerPackage: false }), newProfileManager({ managerPackage: true }), newProfileManager({}), newProfileManager(undefined)]).toEqual([false, true, true, true]);
  });

  it('its styles take every colour from the theme', () => {
    const css = readFileSync(path.join(here, '..', '..', 'styles', 'tools.css'), 'utf8');
    const block = css.slice(css.indexOf('/* Image and video (cockpit plan M1'), css.indexOf('.mv-added {'));
    expect(block.length).toBeGreaterThan(200);
    expect(block).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    const generate = css.slice(css.indexOf('/* Image and video, the Generate tab'), css.indexOf('/* end of the Generate tab */'));
    expect(generate.length).toBeGreaterThan(500);
    expect(generate).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });
});

// ------------------------------------------------------------------------------------------------ the Generate tab (M3)

const setting = (s: Partial<WorkflowSetting> & Pick<WorkflowSetting, 'node' | 'input' | 'kind' | 'value'>): WorkflowSetting => ({ classType: 'KSampler', exposed: true, ...s });
const WORKFLOW: MediaWorkflowView = {
  id: 'c1c2c3d4', name: 'Lighthouse', addedAt: new Date().toISOString(), nodes: 8,
  settings: [
    setting({ node: '3', input: 'seed', kind: 'int', value: 42, title: 'KSampler' }),
    setting({ node: '3', input: 'cfg', kind: 'float', value: 8, title: 'KSampler', label: 'Guidance' }),
    setting({ node: '3', input: 'sampler_name', kind: 'string', value: 'euler', title: 'KSampler', exposed: false }),
    setting({ node: '6', input: 'text', kind: 'string', value: 'a lighthouse at dusk,\noil painting', classType: 'CLIPTextEncode', title: 'Positive prompt', long: true }),
    setting({ node: '10', input: 'enabled', kind: 'boolean', value: true, classType: 'ImageSharpen' }),
  ],
};
const T0 = Date.parse('2026-11-22T14:00:00.000Z');
const RUN: MediaRunView = { id: 'd1d2d3d4', profile: PROFILE.id, profileName: 'ComfyUI AMD', install: INSTALL.id, workflow: WORKFLOW.id, workflowName: 'Lighthouse', state: 'running', startedAt: new Date(T0).toISOString(), limitMin: 20, settings: [{ node: '3', input: 'seed', label: 'KSampler · seed', value: 1234 }], files: [], promptId: 'p-1' };
const gen = (more: Partial<GenerateReport> = {}): GenerateReport => ({ workflows: [WORKFLOW], runs: [], servers: [{ id: PROFILE.id, name: 'ComfyUI AMD', port: 8197, card: 'R9700' }], limits: { maxBytes: 1048576, maxNodes: 500, runLimitDefaultMin: 20, runLimitMaxMin: 120, followEverySec: 2, keepRuns: 20 }, ...more });
const drawGen = (g?: GenerateReport, more: Partial<LocalMediaViewProps> = {}) => draw({ tab: 'generate', gen: g, now: T0 + 35_000, report: report(), ...more });

describe('the Generate tab (Your own workflows, behind Setup)', () => {
  it('is behind Setup as Your own workflows, the third tab (the two modes are Creative Studio and the editor); reading and failing to read say so', () => {
    expect(MEDIA_MODES.map((t) => t.label)).toEqual(['Creative Studio', 'Advanced Workflow Editor']);
    expect(SETUP_TABS.map((t) => t.label)).toEqual(['ComfyUI', 'Servers', 'Your own workflows']);
    expect(drawGen()).toContain('Reading the workflows and runs…');
    expect(drawGen(undefined, { genError: 'boom' })).toContain('<p class="sy-bad" role="alert">Your own workflows could not be read: boom</p>');
    // the panel's own reading line is not shown on this tab
    expect(drawGen(gen(), { report: undefined })).not.toContain('Reading ComfyUI on this PC…');
  });

  it('empty states say the next step: start a server first; export a workflow in API format', () => {
    const none = drawGen(gen({ servers: [], workflows: [] }));
    expect(none).toContain('<button type="button" class="ide-link">Servers tab</button>');
    expect(none.replace(/<[^>]+>/g, '')).toContain(NO_SERVER_TEXT);
    expect(none).toContain(EXPORT_HINT.replace(/'/g, '&#x27;'));
    expect(none).toContain(PICTURES_LATER);
    expect(none).not.toContain('aria-label="Generate with a workflow"');
    expect(none).toContain('No run yet. The last 20 are kept here, each with the settings it used.');
    expect(none).toContain('aria-label="Add a workflow in API format"');
    const noWorkflow = drawGen(gen({ workflows: [] }));
    expect(noWorkflow).not.toContain('Servers tab');
    expect(noWorkflow).toContain(EXPORT_HINT.replace(/'/g, '&#x27;'));
    expect(noWorkflow).not.toContain('aria-label="Generate with a workflow"');
    expect(drawGen(gen({ servers: [] }))).not.toContain(EXPORT_HINT.replace(/'/g, '&#x27;'));
  });

  it('the form shows the exposed settings in their own kinds, the time limit and Generate', () => {
    const html = drawGen(gen());
    expect(html).toContain('aria-label="Generate with a workflow"');
    expect(html).toContain('<option value="e5f6a7b8" selected="">ComfyUI AMD · 127.0.0.1:8197 · R9700</option>');
    expect(html).toContain('<option value="c1c2c3d4" selected="">Lighthouse (8 nodes)</option>');
    const seed = html.slice(html.indexOf('KSampler · seed'), html.indexOf('KSampler · seed') + 260);
    expect(seed).toContain('KSampler · seed<button type="button" class="ide-link lp-flag">New seed</button></span>');
    expect(seed).toContain('<input class="input" type="number" step="1" aria-label="KSampler · seed" value="42"/>');
    expect(html).toContain('<span class="lp-cap">Guidance</span><input class="input" type="number" step="any" aria-label="Guidance" value="8"/>');
    expect(html).toMatch(/<span class="lp-cap">Positive prompt · text<\/span><textarea class="input" rows="3">a lighthouse at dusk,\noil painting<\/textarea>/);
    expect(html).toMatch(/<input type="checkbox" checked=""\/> ImageSharpen · enabled/);
    expect(html).not.toContain('sampler_name');
    expect(html).toMatch(/Time limit <input class="input" type="number" min="1" max="120" step="1" value="20"\/> minutes/);
    expect(html).toMatch(/<button type="submit" class="btn sm primary">Generate<\/button>/);
    expect(html).not.toMatch(/<progress|progress-bar/);
  });

  it('while a run is in flight: its elapsed time and Cancel, no progress bar', () => {
    const html = drawGen(gen({ runs: [{ ...RUN, commitWarning: 'Only 1.0 GiB left before the Windows commit limit.' }], servers: [{ id: PROFILE.id, name: 'ComfyUI AMD', port: 8197, busy: RUN.id }] }));
    expect(html).toContain('<span class="mv-elapsed" role="status">Generating, 0:35</span>');
    expect(html).toMatch(/<button type="button" class="btn sm">Cancel<\/button>/);
    expect(html).not.toMatch(/type="submit" class="btn sm primary">Generate</);
    expect(html).toContain('role="status">running, 0:35</span>');
    expect(html).toContain('Only 1.0 GiB left before the Windows commit limit.');
    expect(html).toContain('it is stopped at its 20-minute limit if it is not done by then.');
    expect(html).not.toMatch(/<progress|progress-bar|%<\//);
  });

  it('a finished run shows its pictures and videos through the service, where each is on disk, and the settings it used', () => {
    const files = [
      { filename: 'test_00001_.png', subfolder: 'lattice', type: 'output', node: '9', kind: 'image' as const, path: 'F:\\C\\P\\ComfyUI\\output\\lattice\\test_00001_.png' },
      { filename: 'clip_00001.mp4', subfolder: '', type: 'output', node: '12', kind: 'video' as const, path: 'F:\\C\\P\\ComfyUI\\output\\clip_00001.mp4' },
      { filename: 'ComfyUI_temp_x_00001_.png', subfolder: '', type: 'temp', node: '11', kind: 'image' as const, path: 'F:\\C\\P\\ComfyUI\\temp\\ComfyUI_temp_x_00001_.png' },
    ];
    const done: MediaRunView = { ...RUN, state: 'done', seconds: 55, endedAt: new Date(T0 + 55_000).toISOString(), files, urls: files.map((f) => `/api/local-media/runs/${RUN.id}/view?filename=${f.filename}&subfolder=${f.subfolder}&type=${f.type}`) };
    const html = drawGen(gen({ runs: [done] }));
    expect(html).toContain('<span class="sy-ok" role="status">done in 55 s</span>');
    expect(html).toContain(`<img src="/api/local-media/runs/${RUN.id}/view?filename=test_00001_.png&amp;subfolder=lattice&amp;type=output" alt="test_00001_.png, made by Lighthouse" loading="lazy"/>`);
    expect(html).toContain(`<video src="/api/local-media/runs/${RUN.id}/view?filename=clip_00001.mp4&amp;subfolder=&amp;type=output" controls="" preload="metadata"`);
    expect(html).toContain('F:\\C\\P\\ComfyUI\\output\\lattice\\test_00001_.png</code>');
    expect(html).toContain('a preview, kept in ComfyUI&#x27;s temp folder until it restarts');
    expect(html).toContain('class="mv-results mv-newest"');
    expect(html).toContain('<dt>KSampler · seed</dt><dd>1234</dd>');
    // not shown while that ComfyUI is not running: the paths and why
    const away = drawGen(gen({ runs: [{ ...done, urls: undefined, viewNote: 'Start ComfyUI AMD again to see them here; the files are on disk where listed.' }] }));
    expect(away).not.toContain('<img');
    expect(away).toContain('Start ComfyUI AMD again to see them here; the files are on disk where listed.');
    expect(away).toContain('F:\\C\\P\\ComfyUI\\output\\clip_00001.mp4');
  });

  it('a failed run shows ComfyUI\'s own words; a stopped one why', () => {
    const failed = drawGen(gen({ runs: [{ ...RUN, state: 'failed', failure: 'StandinFail (node 50) failed: torch.OutOfMemoryError: HIP out of memory.' }] }));
    expect(failed).toContain('<span class="sy-bad" role="status">failed</span>');
    expect(failed).toContain('<p class="sy-bad tiny">StandinFail (node 50) failed: torch.OutOfMemoryError: HIP out of memory.</p>');
    const stopped = drawGen(gen({ runs: [{ ...RUN, state: 'stopped', detail: 'Stopped at its 20-minute limit: Lattice Aspect asked ComfyUI to interrupt it.' }] }));
    expect(stopped).toContain('<p class="sy-warn tiny">Stopped at its 20-minute limit: Lattice Aspect asked ComfyUI to interrupt it.</p>');
  });

  it('a workflow row counts its exposed settings; its settings editor groups the plain inputs by node with ticks and labels', () => {
    const html = drawGen(gen());
    expect(html).toContain('4 of 5 settings on the form');
    expect(html).toMatch(/>Settings<\/button> <button type="button" class="ide-link">Rename<\/button> <button type="button" class="ide-link">Remove<\/button>/);
    const ed = renderToStaticMarkup(createElement(WorkflowSettings, { w: WORKFLOW, onDone: () => undefined }));
    expect(ed).toContain('role="group" aria-label="KSampler, node 3"');
    expect(ed).toContain('role="group" aria-label="Positive prompt, node 6"');
    expect(ed).toMatch(/<input type="checkbox" checked=""\/> <code>seed<\/code><span class="faint tiny">whole number<\/span>/);
    expect(ed).toMatch(/<input type="checkbox"\/> <code>sampler_name<\/code><span class="faint tiny">text<\/span>/);
    expect(ed).toContain('value="Guidance"');
    expect(ed).toContain('aria-label="Label for seed of node 3"');
    expect(ed).not.toContain('Label for sampler_name');
    expect(ed).toContain('4 ticked');
  });
});
