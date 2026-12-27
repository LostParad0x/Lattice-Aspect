import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ComfyInstall, MediaProfileView, MediaReport } from '@shared/local-media';
import { MANAGER_WHY, guardLine, startableProfile } from '@shared/local-media';
import type { IssueChange } from '../../queries/live';

/**
 * Image and video's two modes (the owner, 2026-11-22) and the Advanced Workflow Editor (docs/LOCAL-MEDIA.md, "Two modes"):
 * the switch, the Setup door, the seam Creative Studio's builder changes, what the editor shows for each state of ComfyUI
 * (its one-press card, the bar while it runs, ComfyUI's page in a frame, a view of the desktop app, or the sentence through
 * the remote door), and the frame's sandbox. Drawn from fixtures: nothing is fetched and nothing starts.
 */

vi.mock('../../workspaces/dock', () => {
  const main = { ws: () => undefined, open: () => 'p_new', setParams: () => undefined, focus: () => undefined };
  return { dock: { open: main.open, focus: main.focus, setContext: () => undefined, api: undefined }, docks: { main } };
});
vi.mock('../../queries/live', () => ({ subscribeIssues: (_p: string, _fn: (c: IssueChange) => void) => () => undefined }));
// the page's drag state is a client-only store (no server snapshot): drawn here as no drag in progress
vi.mock('../../workspaces/overlays', async (original) => ({ ...(await original<Record<string, unknown>>()), useDragging: () => false }));

import { LocalMediaView, type LocalMediaViewProps } from '../LocalMedia';
import { EditorCard, WorkflowEditor, AWAY_TEXT, EDITOR_LEAD, NONE_TEXT, NO_MANAGER_PACKAGE_NOTE, START_LABEL, blockedWords, type WorkflowEditorProps } from '../WorkflowEditor';
import { FRAME_ALLOW, FRAME_SANDBOX, MEDIA_MODES, SETUP_TABS, editorEmbed, editorState, modeOf, nativeViewId, setupTabOf } from '../media-modes';
import { panelType } from '../registry';

const here = path.dirname(fileURLToPath(import.meta.url));
const GIB = 1024 ** 3;
const INSTALL: ComfyInstall = {
  id: 'a1b2c3d4', kind: 'portable', folder: 'F:\\Local AI\\Comfy AMD', root: 'F:\\Local AI\\Comfy AMD\\ComfyUI_windows_portable_amd\\ComfyUI_windows_portable', python: 'F:\\Local AI\\Comfy AMD\\ComfyUI_windows_portable_amd\\ComfyUI_windows_portable\\python_embeded\\python.exe',
  mainArg: 'ComfyUI\\main.py', pythonSha256: 'a'.repeat(64), mainSha256: 'b'.repeat(64), version: '0.42.1', customNodes: ['rgthree-comfy'], modelPaths: [], readAt: new Date().toISOString(),
};
const PROFILE = { id: 'e5f6a7b8', name: 'ComfyUI AMD', install: INSTALL.id, port: 8197, card: 'R9700', memory: ['dynamic-vram', 'fast-disk'] as MediaProfileView['profile']['memory'] };
const COMMAND = { command: INSTALL.python, args: [], env: {}, cwd: INSTALL.root, line: '…' };
const STATS = { at: 'now', version: '0.42.1', device: 'cuda:0 AMD Radeon AI PRO R9700 : native', vramTotal: 32 * GIB, vramFree: 30 * GIB, ramTotal: 64 * GIB, ramFree: 41.9 * GIB };
const view = (more: Partial<MediaProfileView> = {}, profile: Partial<MediaProfileView['profile']> = {}): MediaProfileView => ({ profile: { ...PROFILE, ...profile }, installLabel: `ComfyUI 0.42.1, portable, in ${INSTALL.root}`, command: COMMAND, state: 'stopped', ...more });
const running = (more: Partial<MediaProfileView> = {}, profile: Partial<MediaProfileView['profile']> = {}) => view({ state: 'running', since: new Date().toISOString(), pid: 4242, url: 'http://127.0.0.1:8197', stats: STATS, ...more }, profile);
const report = (more: Partial<MediaReport> = {}): MediaReport => ({ installs: [{ install: INSTALL, profiles: ['ComfyUI AMD'] }], profiles: [view()], memoryFloorGiB: 4, guard: { watching: false, everySec: 3 }, knownCards: ['R9700'], startLimitSec: 300, ...more });
const watching = { watching: true, everySec: 3, lastAvailableBytes: 41.9 * GIB };
const panel = (props: LocalMediaViewProps) => renderToStaticMarkup(createElement(LocalMediaView, props));
const editor = (props: Partial<WorkflowEditorProps>) => renderToStaticMarkup(createElement(WorkflowEditor, { shown: true, panelId: 'p1', embed: 'frame', ...props }));
const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&#x27;/g, '\'').replace(/&amp;/g, '&');

describe('two modes and the Setup door', () => {
  it('draws the owner\'s two modes in the segmented control with the Setup door beside them', () => {
    expect(MEDIA_MODES).toEqual([{ id: 'studio', label: 'Creative Studio' }, { id: 'editor', label: 'Advanced Workflow Editor' }]);
    const html = panel({ report: report() });
    expect(html).toMatch(/<div class="seg small mv-modes" role="tablist" aria-label="Image and video modes">/);
    expect(html).toMatch(/aria-selected="true" aria-pressed="true">Creative Studio<\/button>/);
    expect(html).toMatch(/aria-selected="false" aria-pressed="false">Advanced Workflow Editor<\/button>/);
    expect(html).toMatch(/<button type="button" class="lm-door-btn mv-door" aria-expanded="false" aria-controls="[^"]+-setup">.*Setup<\/button>/);
    expect(html).toContain('ComfyUI on this PC: its folders, launch profiles, memory guard and your own workflows.');
    // closed: no Setup tab is drawn; Creative Studio's content is
    expect(html).not.toContain('aria-label="Setup tabs"');
    expect(html).toContain('aria-label="Creative Studio"');
  });

  it('behind the open door: the ComfyUI, Servers and Your own workflows tabs in place of the mode\'s content, neither mode selected', () => {
    expect(SETUP_TABS).toEqual([{ id: 'comfyui', label: 'ComfyUI' }, { id: 'servers', label: 'Servers' }, { id: 'generate', label: 'Your own workflows' }]);
    const html = panel({ report: report(), door: true, tab: 'servers' });
    expect(html).toMatch(/aria-expanded="true"/);
    expect(html).toMatch(/role="tablist" aria-label="Setup tabs"><button[^>]*aria-selected="false"[^>]*>ComfyUI<\/button><button[^>]*aria-selected="true"[^>]*>Servers<\/button><button[^>]*aria-selected="false"[^>]*>Your own workflows<\/button>/);
    expect(html).toContain('aria-label="ComfyUI profiles"');
    expect(html).toContain('aria-label="Memory guard"');
    expect(html).not.toMatch(/aria-selected="true" aria-pressed="true">(Creative Studio|Advanced Workflow Editor)</);
    expect(html).not.toContain('aria-label="Creative Studio"');
    expect(html).not.toContain('mv-editor-host');
    expect(panel({ report: report(), door: true })).toContain('aria-label="ComfyUI installs"');
  });

  it('with no ComfyUI added the door stays closed: each mode says so itself and offers Setup', () => {
    const none = report({ installs: [], profiles: [] });
    const studio = panel({ report: none });
    expect(studio).toMatch(/aria-expanded="false"/);
    expect(studio).toContain('aria-label="Creative Studio"');
    expect(studio).not.toContain('aria-label="Setup tabs"');
    const ed = text(panel({ report: none, mode: 'editor', embed: 'frame' }));
    expect(ed).toContain(NONE_TEXT);
    expect(ed).toContain('Open Setup');
    const src = readFileSync(path.join(here, '..', 'LocalMedia.tsx'), 'utf8');
    expect(src).toContain('const [door, setDoor] = useState(false);');
  });

  it('the panel\'s parameters: the mode, Setup\'s tab and the editor\'s profile; a workspace saved on the Generate tab opens Creative Studio', () => {
    const def = panelType('local-media')!;
    expect(def.parse({ mediaMode: 'editor', mediaTab: 'servers', editorProfile: 'e5f6a7b8' })).toEqual({ mediaMode: 'editor', mediaTab: 'servers', editorProfile: 'e5f6a7b8' });
    expect(def.parse({ mediaMode: 'nodes', editorProfile: '../x', mediaTab: 'gallery' })).toEqual({});
    expect([modeOf({}), modeOf({ mediaTab: 'generate' }), modeOf({ mediaMode: 'editor' })]).toEqual(['studio', 'studio', 'editor']);
    expect([setupTabOf({ mediaTab: 'generate' }), setupTabOf({ mediaTab: 'servers' }), setupTabOf({})]).toEqual(['generate', 'servers', 'comfyui']);
    expect(def.description).toMatch(/in Creative Studio or the Advanced Workflow Editor/);
  });

  it('Creative Studio mounts the Studio through one import (the seam); the Generate tab is Setup\'s Your own workflows', () => {
    const src = readFileSync(path.join(here, '..', 'LocalMedia.tsx'), 'utf8');
    const seam = src.split(/\r?\n/).filter((l) => /CreativeStudio\b/.test(l) && l.startsWith('import'));
    expect(seam).toEqual(["import { CreativeStudio } from './CreativeStudio';"]);
    expect(src).toContain('<CreativeStudio {...studioProps} />');
    // the Studio reads its own report: drawn here before it has one
    expect(panel({ report: report() })).toContain('Opening Creative Studio…');
    // the Generate tab as it was, behind the door: its own empty state with its own Servers tab link
    const gen = { workflows: [], runs: [], servers: [], limits: { maxBytes: 1, maxNodes: 1, runLimitDefaultMin: 20, runLimitMaxMin: 120, followEverySec: 2, keepRuns: 20 } };
    const html = panel({ report: report(), door: true, tab: 'generate', gen, now: 0 });
    expect(html).toContain('<button type="button" class="ide-link">Servers tab</button>');
    expect(html).toContain('aria-label="Add a workflow in API format"');
    expect(panel({ report: report(), gen, now: 0 })).not.toContain('aria-label="Add a workflow in API format"');
  });

  it('the editor\'s mode draws the editor in place of Creative Studio; a page kept open stays mounted, hidden, while Creative Studio shows', () => {
    const html = panel({ report: report(), mode: 'editor', embed: 'frame' });
    expect(html).toContain('<div class="mv-editor-host" role="tabpanel"');
    expect(html).not.toContain('aria-label="Creative Studio"');
    expect(html).toContain(START_LABEL);
    const kept = panel({ report: report({ profiles: [running()], guard: watching }), mode: 'studio', keepEditor: true, embed: 'frame' });
    expect(kept).toContain('aria-label="Creative Studio"');
    expect(kept).toMatch(/<div class="mv-editor-host" role="tabpanel" aria-labelledby="[^"]+" hidden="">/);
    expect(kept).toContain('<iframe');
    expect(panel({ report: report({ profiles: [running()] }), mode: 'studio' })).not.toContain('mv-editor-host');
  });
});

describe('the editor: what it shows for each state of ComfyUI', () => {
  it('chooses the page while a profile runs or restarts as asked, a start under way, the card, or the sentence with no ComfyUI', () => {
    expect(editorState(undefined)).toEqual({ kind: 'reading' });
    expect(editorState(report({ installs: [], profiles: [] }))).toEqual({ kind: 'none' });
    const two = report({ profiles: [view(), view({}, { id: 'f0f0f0f0', name: 'ComfyUI NVIDIA', port: 8198 })] });
    expect(editorState(two)).toMatchObject({ kind: 'ready', start: { profile: { id: PROFILE.id } } });
    expect(editorState(two, 'f0f0f0f0')).toMatchObject({ kind: 'ready', start: { profile: { id: 'f0f0f0f0' } } });
    // none can start (its install was removed): the press makes a new profile
    expect(editorState(report({ profiles: [view({ command: undefined, commandProblem: 'Its install was removed.' })] }))).toEqual({ kind: 'ready' });
    expect(editorState(report({ profiles: [] }))).toEqual({ kind: 'ready' });
    expect(editorState(report({ profiles: [view({ state: 'failed', detail: 'boom' })] }))).toMatchObject({ kind: 'ready', last: { detail: 'boom' } });
    expect(editorState(report({ profiles: [view({ state: 'starting' })] })).kind).toBe('starting');
    expect(editorState(report({ profiles: [view({ state: 'starting', restarting: true })] })).kind).toBe('restarting');
    expect(editorState(report({ profiles: [view({ state: 'stopping' })] })).kind).toBe('stopping');
    const both = report({ profiles: [running(), running({}, { id: 'f0f0f0f0', name: 'B', port: 8198 })] });
    expect(editorState(both, 'f0f0f0f0')).toMatchObject({ kind: 'running', view: { profile: { id: 'f0f0f0f0' } } });
    expect(startableProfile(both.profiles, 'zzzzzzzz')?.profile.id).toBe(PROFILE.id);
  });

  it('with no ComfyUI added: one sentence and the Setup door, nothing to start', () => {
    const html = editor({ report: report({ installs: [], profiles: [] }) });
    expect(text(html)).toContain(NONE_TEXT);
    expect(html).toMatch(/<button type="button" class="btn primary oc-go">Open Setup<\/button>/);
    expect(html).not.toContain(START_LABEL);
  });

  it('with an install and no profile: one button that makes a profile with dynamic VRAM, disk offload, no pinned memory and ComfyUI-Manager on', () => {
    const html = editor({ report: report({ profiles: [] }) });
    expect(html).toContain('<section class="oc mv-card" aria-label="Advanced Workflow Editor">');
    expect(text(html)).toContain(EDITOR_LEAD);
    expect(html).toMatch(/<button type="button" class="btn primary oc-go">Start ComfyUI and open the editor<\/button>/);
    expect(text(html)).toContain('StartsA new profileon the first free port from 8188 to 8199');
    expect(text(html)).toContain('MemoryDynamic VRAM, Disk offload, No pinned memoryComfyUI-Manager on');
    // without the package the new profile has it off, and the card says why in a few words
    expect(text(editor({ report: report({ profiles: [], installs: [{ install: INSTALL, profiles: [], managerPackage: false }] }) }))).toContain('MemoryDynamic VRAM, Disk offload, No pinned memoryComfyUI-Manager off: this ComfyUI does not have it');
    expect(text(html)).toContain('Memory guardEnds it under 4 GiBof available RAM, read every 3 s');
    expect(text(html)).toContain('ComfyUI 0.42.1');
    expect(text(html)).toContain(`portable build in ${INSTALL.root}`);
    expect(text(html)).toContain('Nothing starts until you press it. ComfyUI listens on 127.0.0.1 only');
    expect(text(html)).toContain(MANAGER_WHY);
    expect(html).not.toContain('<select');
  });

  it('with saved profiles: the one it starts, a choice when there are several, the last failure and its log, the press under way', () => {
    const one = editor({ report: report() });
    expect(text(one)).toContain('StartsComfyUI AMDon 127.0.0.1:8197, the R9700');
    expect(text(one)).toContain('ComfyUI-Manager off in this profile');
    expect(text(one)).not.toContain(MANAGER_WHY);
    const two = editor({ report: report({ profiles: [view(), view({}, { id: 'f0f0f0f0', name: 'ComfyUI NVIDIA', port: 8198, card: undefined, manager: true })] }), chosen: 'f0f0f0f0' });
    expect(two).toContain('<option value="f0f0f0f0" selected="">ComfyUI NVIDIA · 127.0.0.1:8198</option>');
    expect(two).toContain('<option value="e5f6a7b8">ComfyUI AMD · 127.0.0.1:8197 · R9700</option>');
    expect(text(two)).toContain('ComfyUI-Manager on');
    const failed = editor({ report: report({ profiles: [view({ state: 'failed', detail: 'ComfyUI AMD ended with exit code 1 before it answered.', lines: ['ModuleNotFoundError: torch'] })] }) });
    expect(failed).toContain('<p class="sy-bad tiny">ComfyUI AMD ended with exit code 1 before it answered.</p>');
    expect(failed).toContain('<details class="mv-log" open="">');
    const guarded = editor({ report: report({ profiles: [view({ state: 'failed', guardStop: { at: '2026-11-22T14:02:00.000Z', availableBytes: 0.1 * GIB, floorBytes: 4 * GIB, confirmed: true } })] }) });
    expect(guarded).toMatch(/role="note">The memory guard ended ComfyUI AMD at .*: the PC had 0\.1 GiB of RAM available, under the 4\.0 GiB floor/);
    expect(editor({ report: report(), busy: 'quick' })).toMatch(/<button type="button" class="btn primary oc-go" disabled="">Starting…<\/button>/);
    expect(editor({ report: report(), actionError: 'Qwen 27B is using the R9700. Stop it before starting ComfyUI AMD: both need most of its memory.' })).toMatch(/role="alert">Qwen 27B is using the R9700/);
  });

  it('while it starts: how long so far, the memory guard and Stop; nothing of the page yet', () => {
    const since = '2026-11-22T14:00:00.000Z';
    const html = editor({ report: report({ profiles: [view({ state: 'starting', since, lines: ['Loading custom nodes'] })], guard: { watching: true, everySec: 3 } }), now: Date.parse(since) + 12_000 });
    expect(text(html)).toContain('Starting ComfyUI…ComfyUI AMD is starting on 127.0.0.1:8197, 12 s so far. The editor opens when ComfyUI answers');
    expect(text(html)).toContain('Memory guard: it ends ComfyUI when the PC\'s available RAM stays under 4 GiB.');
    expect(html).toMatch(/<button type="button" class="btn">Stop<\/button>/);
    expect(html).not.toContain('<iframe');
    expect(html).toContain('Loading custom nodes');
  });
});

describe('the editor while ComfyUI runs: the bar and ComfyUI\'s page', () => {
  const live = report({ profiles: [running()], guard: watching });

  it('a slim bar with the health line, the memory guard\'s reading and Stop above the page', () => {
    const html = editor({ report: live });
    expect(html).toContain('<div class="mv-bar" role="group" aria-label="ComfyUI">');
    expect(html).toContain('<b class="mv-bar-name">ComfyUI AMD</b>');
    expect(html).toContain('<span class="faint mv-bar-at">127.0.0.1:8197</span>');
    expect(html).toContain('aria-label="Health" title="ComfyUI 0.42.1 · cuda:0 AMD Radeon AI PRO R9700 : native · VRAM 30.0 GiB free of 32.0 GiB · RAM 41.9 GiB free of 64.0 GiB"');
    expect(guardLine(live)).toBe('Memory guard: 41.9 GiB of RAM available; it ends ComfyUI under 4 GiB.');
    expect(html).toContain(`aria-label="Memory guard" title="${guardLine(live)}"`);
    expect(html).toMatch(/<button type="button" class="btn sm">Stop<\/button>/);
    expect(editor({ report: live, busy: `${PROFILE.id}:stop` })).toMatch(/disabled="">Stopping…<\/button>/);
    // the profile saved before ComfyUI-Manager says it is off, and where to turn it on
    expect(text(html)).toContain('ComfyUI-Manager is off in this profile, so its page has no manager.');
    expect(text(editor({ report: report({ profiles: [running({}, { manager: true })], guard: watching }) }))).not.toContain('ComfyUI-Manager is off');
    // an install with no ComfyUI-Manager package (2026-11-23): said once, plainly, with no "turn it on" that would do nothing
    const noPkg = text(editor({ report: report({ installs: [{ install: INSTALL, profiles: ['ComfyUI AMD'], managerPackage: false }], profiles: [running()], guard: watching }) }));
    expect(noPkg).toContain(NO_MANAGER_PACKAGE_NOTE);
    expect(noPkg).not.toContain('Turn it on in Setup');
  });

  it('in a browser tab: ComfyUI\'s own page in a frame, filling the rest, with the sandbox that keeps the app\'s tab its own', () => {
    const html = editor({ report: live, embed: 'frame' });
    expect(html).toContain(`<iframe class="mv-frame" src="http://127.0.0.1:8197" title="ComfyUI, ComfyUI AMD" sandbox="${FRAME_SANDBOX}" allow="${FRAME_ALLOW}" allowFullScreen="">`);
    expect(html).toMatch(/<a class="ide-link" href="http:\/\/127\.0\.0\.1:8197" target="_blank" rel="noreferrer"[^>]*>Open in a new tab<\/a>/);
    expect(html).not.toContain('Page tools');
    const tokens = FRAME_SANDBOX.split(' ');
    for (const t of ['allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-popups', 'allow-popups-to-escape-sandbox', 'allow-downloads', 'allow-modals']) expect(tokens).toContain(t);
    expect(tokens.some((t) => t.startsWith('allow-top-navigation'))).toBe(false);
    expect(FRAME_ALLOW).toBe('clipboard-read; clipboard-write; fullscreen');
  });

  it('in the desktop app: a placeholder the page is laid over, its own tools and a Browser panel of its own; through the remote door: why not', () => {
    const native = editor({ report: live, embed: 'native' });
    expect(native).not.toContain('<iframe');
    expect(native).toContain('<div class="mv-page" aria-label="ComfyUI, ComfyUI AMD">');
    expect(native).toContain('>Page tools</button>');
    expect(native).toContain('>Open in a Browser panel</button>');
    const away = editor({ report: live, embed: 'away' });
    expect(text(away)).toContain(AWAY_TEXT);
    expect(away).not.toContain('<iframe');
    expect(away).not.toContain('Open in a new tab');
  });

  it('a restart ComfyUI asks for keeps its page and says so on the bar', () => {
    const html = editor({ report: report({ profiles: [view({ state: 'starting', restarting: true, restarts: 1 }, { manager: true })], guard: watching }) });
    expect(html).toContain('<span class="mv-bar-dot mv-bar-wait" aria-hidden="true">');
    expect(text(html)).toContain('Restarting, as ComfyUI asked (restart 1)…');
    expect(html).toContain('<iframe');
  });

  it('says why the desktop app\'s embedded page could not do something', () => {
    expect(blockedWords({ kind: 'download', detail: 'workflow.json', at: 0 })).toMatch(/^ComfyUI's page tried to save workflow\.json\. The desktop app's embedded pages do not save files: ComfyUI keeps what it makes in its output folder/);
    expect(blockedWords({ kind: 'popup', detail: 'https://github.com/x', at: 0 })).toBe('ComfyUI\'s page asked to open https://github.com/x in a new window.');
    expect(blockedWords({ kind: 'permission', detail: 'clipboard-sanitized-write', at: 0 })).toBe('ComfyUI\'s page asked for clipboard sanitized write, which the desktop app does not give its embedded pages.');
  });
});

describe('how the page is embedded, by the kind of window', () => {
  it('the desktop app lays a view; a browser tab on the PC frames it; the remote door cannot reach 127.0.0.1', () => {
    expect(editorEmbed({ desktop: true, hostname: '127.0.0.1' })).toBe('native');
    expect(editorEmbed({ desktop: false, hostname: '127.0.0.1' })).toBe('frame');
    expect(editorEmbed({ desktop: false, hostname: 'localhost' })).toBe('frame');
    expect(editorEmbed({ desktop: false, hostname: 'a-pc.example.ts.net' })).toBe('away');
    expect(editorEmbed({ desktop: false, hostname: '192.168.1.20' })).toBe('away');
    expect(nativeViewId('local-media:abc/1')).toBe('cf-local-media-abc-1');
    expect(nativeViewId('x'.repeat(100))).toHaveLength(80);
  });

  it('its styles take every colour from the theme', () => {
    const css = readFileSync(path.join(here, '..', '..', 'styles', 'tools.css'), 'utf8');
    const block = css.slice(css.indexOf('/* Image and video\'s two modes and the Advanced Workflow Editor'), css.indexOf('/* end of the two modes */'));
    expect(block.length).toBeGreaterThan(800);
    expect(block).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
    expect(block).toContain('.mv-editor-host[hidden]');
  });
});

describe('the card stands alone', () => {
  it('EditorCard draws nothing for a running profile (the editor draws the page)', () => {
    const st = editorState(report({ profiles: [running()] }));
    expect(renderToStaticMarkup(createElement(EditorCard, { shown: true, panelId: 'p1', st, report: report() }))).toBe('');
  });
});
