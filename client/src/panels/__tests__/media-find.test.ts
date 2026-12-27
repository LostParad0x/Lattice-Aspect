import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ComfyCandidate, ComfyInstallPlan, ComfyInstallView, FinderReport, FindReport } from '@shared/local-media-find';
import { FIND_LIMITS, FIND_WHAT, NO_CARD_TEXT } from '@shared/local-media-find';
import { sizeText } from '@shared/local-oneclick';
import type { InstallsAdded } from '@shared/local-media';
import type { IssueChange } from '../../queries/live';

/**
 * Find it, or install it (2026-11-23; docs/LOCAL-MEDIA.md): the card both modes show while no ComfyUI is set up, and Setup
 * shows at its top. Drawn from fixtures: nothing is fetched, scanned or downloaded.
 */

vi.mock('../../workspaces/dock', () => {
  const main = { ws: () => undefined, open: () => 'p_new', setParams: () => undefined, focus: () => undefined };
  return { dock: { open: main.open, focus: main.focus, setContext: () => undefined, api: undefined }, docks: { main } };
});
vi.mock('../../queries/live', () => ({ subscribeIssues: (_p: string, _fn: (c: IssueChange) => void) => () => undefined }));
vi.mock('../../workspaces/overlays', async (original) => ({ ...(await original<Record<string, unknown>>()), useDragging: () => false }));

import { FOLD_AT, FindComfy, FindNotice, NOTICE_START, findState, noticeStep, wantsCheck, type FindProps, type NoticeEvent, type NoticeState } from '../MediaFind';
import { CreativeStudioView } from '../CreativeStudio';
import { EditorCard } from '../WorkflowEditor';
import { LocalMediaView } from '../LocalMedia';

const here = path.dirname(fileURLToPath(import.meta.url));
const GIB = 1024 ** 3;
const OWNER = 'F:\\Local AI\\Comfy AMD\\ComfyUI_windows_portable_amd\\ComfyUI_windows_portable';
const BACKUP = 'E:\\F-Drive-Backup\\Local AI\\Comfy AMD\\ComfyUI_windows_portable_amd\\ComfyUI_windows_portable';
const cand = (root: string, more: Partial<ComfyCandidate> = {}): ComfyCandidate => ({ root, kind: 'portable', version: '0.42.1', card: 'amd', running: false, backup: false, why: ['a folder named "Comfy AMD" in F:\\Local AI'], sources: ['folder'], usable: true, ...more });
const found = (candidates: ComfyCandidate[], more: Partial<FindReport> = {}): FindReport => ({ state: 'done', at: '2026-11-23T05:00:00Z', tookMs: 775, listed: 1846, candidates, notes: [], limits: FIND_LIMITS, ...more });
const PLAN: ComfyInstallPlan = {
  at: '2026-11-23T05:00:00Z', card: { vendor: 'amd', name: 'AMD Radeon AI PRO R9700', memoryBytes: 32 * GIB, engine: 'comfyui-portable-amd' }, engineName: 'ComfyUI portable (AMD)', repo: 'Comfy-Org/ComfyUI', tag: 'v0.46.0', publishedAt: '2026-11-18T22:55:32Z',
  asset: { name: 'ComfyUI_windows_portable_amd.7z', bytes: 1_702_415_528, sha256: '00f42ed58381e194892b74e9085d4d5666fac1aab8f021094c3a745e9b52ad97' }, folder: 'C:\\Users\\owner\\Lattice Aspect\\ComfyUI', target: 'C:\\Users\\owner\\Lattice Aspect\\ComfyUI\\ComfyUI_windows_portable',
  room: { neededBytes: 1_702_415_528 * 5, freeBytes: 1400 * GIB, enough: true, drive: 'C:\\' },
};
const finder = (find: FindReport, install: Partial<FinderReport['install']> = {}): FinderReport => ({ find, install: { plan: null, install: null, checking: false, ...install } });
const run = (more: Partial<ComfyInstallView> = {}): ComfyInstallView => ({
  id: 'abcd1234', state: 'running', step: 'download', steps: [{ step: 'release', state: 'done', detail: `v0.46.0, published 2026-11-18: ComfyUI_windows_portable_amd.7z, ${sizeText(1_702_415_528)}, with its SHA-256.` },{ step: 'download', state: 'running' }, { step: 'unpack', state: 'waiting' }, { step: 'check', state: 'waiting' }, { step: 'place', state: 'waiting' }],
  tag: 'v0.46.0', card: 'AMD Radeon AI PRO R9700', asset: { name: 'ComfyUI_windows_portable_amd.7z', bytes: 1_702_415_528 }, verified: null, startedAt: '2026-11-23T05:01:00Z',
  download: { id: 'd1', state: 'downloading', source: 'release-assets.githubusercontent.com', folder: 'x', fileName: 'ComfyUI_windows_portable_amd.7z', target: 'x', receivedBytes: 851_207_764, totalBytes: 1_702_415_528, resumedFrom: 0, bytesPerSecond: 98_000_000, startedAt: '2026-11-23T05:01:01Z', checksum: { expected: 'a'.repeat(64), source: 'list', verified: null } },
  ...more,
});
const draw = (p: Partial<FindProps>) => renderToStaticMarkup(createElement(FindComfy, { ...p }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

describe('what the card shows', () => {
  it('chooses its state from the report: the look, an install, the offer, the download card, Setup\'s list', () => {
    expect(findState(undefined, false, false)).toBe('reading');
    expect(findState(finder(found([], { state: 'never' })), false, false)).toBe('scanning');
    expect(findState(finder(found([], { state: 'never' })), true, false)).toBe('listed');
    expect(findState(finder(found([], { state: 'scanning' })), true, false)).toBe('scanning');
    expect(findState(finder(found([cand(OWNER)])), false, false)).toBe('found');
    expect(findState(finder(found([cand(BACKUP, { backup: true })])), false, false)).toBe('download');
    expect(findState(finder(found([cand(OWNER)])), false, true)).toBe('download');
    expect(findState(finder(found([cand(OWNER)])), true, false)).toBe('listed');
    expect(findState(finder(found([]), { install: run() }), false, false)).toBe('installing');
    expect(findState(finder(found([]), { install: run({ state: 'failed' }) }), true, false)).toBe('installing');
    expect(findState(finder(found([]), { install: run({ state: 'done' }) }), true, false)).toBe('listed');
    expect(wantsCheck(finder(found([])), false, false)).toBe(true);
    expect(wantsCheck(finder(found([]), { plan: PLAN }), false, false)).toBe(false);
    expect(wantsCheck(finder(found([]), { checking: true }), false, false)).toBe(false);
    expect(wantsCheck(finder(found([cand(OWNER)])), false, false)).toBe(false);
  });

  it('while it looks: what it does and that it changes nothing', () => {
    const t = text(draw({ finder: finder(found([], { state: 'scanning' })) }));
    expect(t).toContain('Looking for ComfyUI on this PC…');
    expect(t).toContain(FIND_WHAT);
  });

  it('found: the owner\'s install in plain words with Use this one; the others beneath, a backup copy marked and Comfy Desktop listed only', () => {
    const desktop = cand('C:\\Users\\owner\\AppData\\Local\\Programs\\ComfyUI\\resources\\ComfyUI', { kind: 'manual', card: undefined, version: '0.44.0', sources: ['desktop'], usable: false, whyNot: 'Comfy Desktop\'s own ComfyUI: Comfy Desktop starts it with its own folders for models and outputs, which Lattice Aspect cannot pass yet, so it is listed only. Use Comfy Desktop for it, or install a portable copy here.', why: ['Comfy Desktop\'s own ComfyUI'] });
    const html = draw({ finder: finder(found([cand(OWNER, { running: true, pid: 73188, sources: ['running', 'folder'], why: ['running now (PID 73188)', 'a folder named "Comfy AMD" in F:\\Local AI'] }), desktop, cand(BACKUP, { backup: true, logAt: '2026-10-28T23:56:35Z' })])) });
    const t = text(html);
    expect(t).toContain('ComfyUI 0.42.1 found');
    expect(t).toContain(`in ${OWNER}`);
    expect(t).toContain('running now (PID 73188)');
    expect(t).toContain('the AMD build');
    expect(html).toMatch(/<button type="button" class="btn primary oc-go">Use this one<\/button>/);
    expect(t).toContain('Install a fresh copy instead');
    expect(t).toContain('Also found (2)');
    expect(t).toContain('looks like a backup copy');
    expect(html).toContain(`aria-label="ComfyUI 0.42.1 in ${BACKUP}"`);
    // Comfy Desktop: its reason, and no button
    const row = html.slice(html.indexOf('aria-label="ComfyUI 0.44.0 in'));
    expect(row.slice(0, row.indexOf('</li>'))).not.toContain('Use this one');
    expect(t).toContain('which Lattice Aspect cannot pass yet');
    expect(t).toContain(FIND_WHAT);
  });

  it('several found with no main offer than a backup: the download card first, the backup beneath with its own button', () => {
    const t = text(draw({ finder: finder(found([cand(BACKUP, { backup: true })]), { plan: PLAN }) }));
    expect(t).toContain('Download and install ComfyUI');
    expect(t).toContain('No ComfyUI was found on this PC.');
    expect(t).toContain('Found, not offered first (1)');
    expect(t).toContain('looks like a backup copy');
  });

  it('nothing found: what one press will fetch, from where, where it goes and the room, before the press', () => {
    const html = draw({ finder: finder(found([]), { plan: PLAN }) });
    const t = text(html);
    expect(t).toContain('ComfyUI v0.46.0');
    expect(t).toContain('on GitHub, Comfy-Org/ComfyUI');
    expect(t).toContain('AMD Radeon AI PRO R9700');
    expect(t).toContain('ComfyUI portable (AMD)');
    expect(t).toContain(sizeText(1_702_415_528));
    expect(t).toContain('checked against GitHub\'s own SHA-256 when it arrives');
    expect(t).toContain('C:\\Users\\owner\\Lattice Aspect\\ComfyUI');
    expect(t).toContain(`needs about ${sizeText(PLAN.room!.neededBytes)}`);
    expect(t).toContain(`${sizeText(1400 * GIB)} free on C:\\`);
    expect(html).toMatch(/<button type="button" class="btn primary oc-go">Download and install ComfyUI<\/button>/);
    expect(t).toContain('Nothing is downloaded until you press it.');
    // no licence named by the plan (an older service): no line
    expect(html).not.toContain('mf-licence');
    // ComfyUI's licence, as the shipped catalog names it, in the recipes' cards' style (2026-11-23)
    const lic = draw({ finder: finder(found([]), { plan: { ...PLAN, licence: 'GPL-3.0', homepage: 'https://github.com/Comfy-Org/ComfyUI' } }) });
    expect(lic).toContain('<p class="mf-licence">Published as <a href="https://github.com/Comfy-Org/ComfyUI" target="_blank" rel="noreferrer">Comfy-Org/ComfyUI</a> on GitHub, under the GPL-3.0, as its repository says. Lattice Aspect starts it as its own program and bundles none of it.</p>');
    // a release with no SHA-256, a part kept, too little room
    expect(text(draw({ finder: finder(found([]), { plan: { ...PLAN, asset: { ...PLAN.asset!, sha256: null } } }) }))).toContain('GitHub gives no SHA-256 for it, so it cannot be verified');
    expect(text(draw({ finder: finder(found([]), { plan: { ...PLAN, keptBytes: 600 * 1024 ** 2 } }) }))).toContain('600 MiB of it is already here and is resumed');
    const short = draw({ finder: finder(found([]), { plan: { ...PLAN, room: { ...PLAN.room!, freeBytes: 2 * GIB, enough: false } } }) });
    expect(short).toMatch(/<button type="button" class="btn primary oc-go" disabled="">Download and install ComfyUI<\/button>/);
    expect(text(short)).toContain('There is not enough room on C:\\');
  });

  it('with no AMD or NVIDIA card: says so plainly and offers nothing; while it reads: says what it reads', () => {
    const none = draw({ finder: finder(found([]), { plan: { at: 'now', problem: NO_CARD_TEXT } }) });
    expect(text(none)).toContain('ComfyUI needs a graphics card');
    expect(text(none)).toContain(NO_CARD_TEXT);
    expect(none).not.toContain('Download and install ComfyUI</button>');
    expect(text(draw({ finder: finder(found([]), { checking: true }) }))).toContain('Reading this PC\'s graphics card and ComfyUI\'s newest release…');
    expect(text(draw({ finder: finder(found([]), { unavailable: 'Download and install needs Local models\' downloader, and the Local models module is off in this service.' }) }))).toContain('Local models module is off');
  });

  it('mid-install: each step with its mark, the download\'s bytes and speed, and Cancel; ended short: the step named and Try again', () => {
    const html = draw({ finder: finder(found([]), { plan: PLAN, install: run() }) });
    const t = text(html);
    expect(t).toContain('Installing ComfyUI v0.46.0');
    expect(html).toContain('aria-label="Step 1: Read the release, done"');
    expect(html).toContain('aria-label="Step 2: Download, running"');
    expect(html).toContain('aria-label="Step 3: Unpack, later"');
    expect(html).toMatch(/role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="50"/);
    expect(t).toContain(`${sizeText(851_207_764)} of ${sizeText(1_702_415_528)} · 50 % · ${sizeText(98_000_000)}/s`);
    expect(html).toMatch(/<button type="button" class="btn">Cancel<\/button>/);
    const failed = draw({ finder: finder(found([]), { plan: { ...PLAN, keptBytes: PLAN.asset!.bytes }, install: run({ state: 'failed', step: 'unpack', download: null, verified: true, detail: 'Failed at "unpack": tar could not unpack ComfyUI_windows_portable_amd.7z: a stand-in. Nothing is installed.', steps: [{ step: 'release', state: 'done' }, { step: 'download', state: 'done', detail: 'Downloaded and verified: its SHA-256 matches the release\'s.' }, { step: 'unpack', state: 'failed', detail: 'tar could not unpack ComfyUI_windows_portable_amd.7z: a stand-in.' }, { step: 'check', state: 'waiting' }, { step: 'place', state: 'waiting' }] }) }) });
    // the lead names the step and what was kept; the step's own line says why, once
    expect(text(failed)).toContain(`It stopped at "Unpack"; the step below says why. Nothing is installed. The ${sizeText(PLAN.asset!.bytes)} downloaded is kept: Try again goes on from there.`);
    expect(text(failed).split('a stand-in.').length - 1).toBe(1);
    expect(failed).toContain('aria-label="Step 3: Unpack, failed"');
    expect(failed).toMatch(/<button type="button" class="btn primary oc-go">Try again<\/button>/);
    expect(text(failed)).toContain('The download was verified against GitHub\'s SHA-256.');
    expect(text(draw({ finder: finder(found([]), { install: run({ state: 'cancelled', download: null, detail: 'Cancelled at "download". Nothing is installed. The 812 MiB downloaded is kept: Try again goes on from there.' }) }) }))).toContain('The install was cancelled');
  });

  it('in Setup with ComfyUI added: every one not added yet, with Look again and Install a fresh copy', () => {
    const t = text(draw({ hasInstalls: true, finder: finder(found([cand(OWNER, { added: true }), cand(BACKUP, { backup: true })])) }));
    expect(t).toContain('Found on this PC');
    expect(t).toContain('Look again');
    expect(t).toContain('Install a fresh copy');
    expect(t).toContain(BACKUP);
    expect(t).not.toContain(`${OWNER} `);
    // with no offer card there, the one that would have been offered is in the list too
    const other = 'D:\\AI\\ComfyUI_windows_portable';
    const listed = text(draw({ hasInstalls: true, finder: finder(found([cand(other), cand(BACKUP, { backup: true })])) }));
    expect(listed).toContain(other);
    expect(listed).toContain(BACKUP);
  });

  it('a running install\'s "found" line is its other reason, not the running line again', () => {
    const t = text(draw({ finder: finder(found([cand(OWNER, { running: true, pid: 73188, why: ['running now (PID 73188)', 'a folder named "Comfy AMD" in F:\\Local AI'] })])) }));
    expect(t).toContain('running now (PID 73188) found: a folder named "Comfy AMD" in F:\\Local AI');
    expect(t.split('running now (PID 73188)').length - 1).toBe(1);
  });
});

describe('where the card is drawn', () => {
  const props: FindProps = { finder: finder(found([cand(OWNER)])) };
  it('in both modes\' "no ComfyUI yet" state and at the top of Setup', () => {
    const studio = renderToStaticMarkup(createElement(CreativeStudioView, { now: Date.now(), noComfy: createElement(FindComfy, props), report: { recipes: [], comfy: { state: 'none' }, results: [], limits: { keep: 200, runLimitMin: 20, pollSec: 1.5 } } }));
    expect(text(studio)).toContain('ComfyUI 0.42.1 found');
    expect(studio).toContain('class="cs-stage cs-find"');
    expect(text(studio)).not.toContain('Set up ComfyUI to begin');
    const editor = renderToStaticMarkup(createElement(EditorCard, { shown: true, panelId: 'p', st: { kind: 'none' }, noComfy: createElement(FindComfy, props) }));
    expect(text(editor)).toContain('ComfyUI 0.42.1 found');
    const setup = renderToStaticMarkup(createElement(LocalMediaView, { door: true, tab: 'comfyui', report: { installs: [], profiles: [], memoryFloorGiB: 4, guard: { watching: false, everySec: 3 }, knownCards: [], startLimitSec: 300 }, find: props }));
    const s = text(setup);
    expect(s.indexOf('ComfyUI 0.42.1 found')).toBeGreaterThan(-1);
    expect(s.indexOf('ComfyUI 0.42.1 found')).toBeLessThan(s.indexOf('Add a folder'));
  });

  it('Use this one is the Add a folder form\'s own add of the folder found; the scan runs by itself once and on Look again', () => {
    const src = readFileSync(path.join(here, '..', 'LocalMedia.tsx'), 'utf8');
    expect(src).toContain('wsApi.addMediaFolder(c.root, c.kind === \'manual\' ? c.python : undefined)');
    expect(src).toContain('wsApi.addMediaFolder(folder, python)');
    expect(src).toMatch(/hasInstalls \|\| finder\?\.find\.state !== 'never' \|\| scanned\.current/);
    expect(src).toContain('onLookAgain: () => void findAct(\'scan\', () => wsApi.mediaScan())');
    const css = readFileSync(path.join(here, '..', '..', 'styles', 'tools.css'), 'utf8');
    const own = css.slice(css.indexOf('/* Image and video, find it or install it'), css.indexOf('.mv-find .oc'));
    expect(own).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(\d/i);
    expect(own).toContain('.mf-notice {');
  });
});

describe('the line after an install or Use this one (2026-11-23)', () => {
  const DONE = `ComfyUI 0.46.0 is installed in C:\\Users\\owner\\Lattice Aspect\\ComfyUI\\ComfyUI_windows_portable: 21,448 files, ${sizeText(5 * GIB)}. The download was verified against the release's SHA-256. Nothing was run.`;
  const done = run({ state: 'done', step: 'place', download: null, verified: true, detail: DONE, dir: 'C:\\Users\\owner\\Lattice Aspect\\ComfyUI\\ComfyUI_windows_portable' });
  const steps = (events: NoticeEvent[], from: NoticeState = NOTICE_START) => events.reduce(noticeStep, from);
  const ADDED: InstallsAdded = { added: [{ install: { id: 'i1', kind: 'portable', folder: OWNER, root: OWNER, python: `${OWNER}\\python_embeded\\python.exe`, mainArg: 'ComfyUI\\main.py', pythonSha256: 'a', mainSha256: 'b', version: '0.42.1' } as InstallsAdded['added'][number]['install'], profiles: [] }], notes: [] };

  it('appears when the panel reads the install ending, with the service\'s own sentence, and survives the reads after it', () => {
    const s = steps([{ kind: 'finder', install: null }, { kind: 'finder', install: run() }, { kind: 'finder', install: run() }, { kind: 'finder', install: done }]);
    expect(s.text).toBe(DONE);
    expect(s.text).toContain('Nothing was run.');
    // the re-render that follows the install becoming known: the same done install read again, and again
    expect(steps([{ kind: 'finder', install: done }, { kind: 'finder', install: done }], s)).toBe(s);
    // an install that failed or was cancelled sets no line (the card stays and says why)
    expect(steps([{ kind: 'finder', install: run() }, { kind: 'finder', install: run({ state: 'failed' }) }]).text).toBeUndefined();
  });

  it('appears after Use this one, saying what was added, where, and that nothing was run', () => {
    const s = steps([{ kind: 'finder', install: null }, { kind: 'added', added: ADDED, root: OWNER }, { kind: 'finder', install: null }]);
    expect(s.text).toBe(`ComfyUI 0.42.1 is added from ${OWNER}. Its files were read; nothing was run.`);
    expect(steps([{ kind: 'added', added: { added: [], notes: [] }, root: BACKUP }]).text).toBe(`ComfyUI is added from ${BACKUP}. Its files were read; nothing was run.`);
  });

  it('goes away on the mode\'s one press, on Dismiss and on leaving the panel, and does not come back on a later visit', () => {
    const shown = steps([{ kind: 'finder', install: run() }, { kind: 'finder', install: done }]);
    for (const kind of ['press', 'dismiss', 'leave'] as const) {
      const gone = noticeStep(shown, { kind });
      expect(gone.text).toBeUndefined();
      // the panel shown again reads the same done install: no line
      expect(steps([{ kind: 'finder', install: done }], gone).text).toBeUndefined();
    }
    // a fresh panel (a later visit) that reads the done install sets nothing either
    expect(steps([{ kind: 'finder', install: done }, { kind: 'finder', install: done }]).text).toBeUndefined();
  });

  it('is drawn in place in both modes, with Dismiss; the find card is not drawn again under it', () => {
    const line = createElement(FindNotice, { text: DONE });
    const html = renderToStaticMarkup(line);
    expect(html).toContain('role="status"');
    expect(text(html)).toContain(DONE);
    expect(html).toMatch(/<button type="button" class="ide-link">Dismiss<\/button>/);
    const props: FindProps = { finder: finder(found([cand(OWNER)])) };
    const base = { recipes: [], results: [], limits: { keep: 200, runLimitMin: 20, pollSec: 1.5 } };
    // the Studio: above the stage once ComfyUI is known, and in the moment before it reads it so, in place of the card
    const known = text(renderToStaticMarkup(createElement(CreativeStudioView, { now: Date.now(), notice: line, noComfy: createElement(FindComfy, props), report: { ...base, comfy: { state: 'stopped' } } })));
    expect(known).toContain(DONE);
    const before = text(renderToStaticMarkup(createElement(CreativeStudioView, { now: Date.now(), notice: line, noComfy: createElement(FindComfy, props), report: { ...base, comfy: { state: 'none' } } })));
    expect(before).toContain(DONE);
    expect(before).not.toContain('ComfyUI 0.42.1 found');
    // the editor: in its one-press card, and in place of the find card while it reads
    const media = { installs: [{ install: ADDED.added[0]!.install, profiles: [] }], profiles: [], memoryFloorGiB: 4, guard: { watching: false, everySec: 3 }, knownCards: [], startLimitSec: 300 };
    const ready = text(renderToStaticMarkup(createElement(EditorCard, { shown: true, panelId: 'p', report: media, st: { kind: 'ready' }, notice: line })));
    expect(ready).toContain(DONE);
    expect(ready).toContain('Start ComfyUI and open the editor');
    const none = text(renderToStaticMarkup(createElement(EditorCard, { shown: true, panelId: 'p', st: { kind: 'none' }, notice: line, noComfy: createElement(FindComfy, props) })));
    expect(none).toContain(DONE);
    expect(none).not.toContain('ComfyUI 0.42.1 found');
    // the panel wires it: set by the reads and Use this one, put away by Create, the editor's press, Dismiss and leaving
    const src = readFileSync(path.join(here, '..', 'LocalMedia.tsx'), 'utf8');
    expect(src).toContain('noticeTo({ kind: \'finder\', install: finder?.install.install })');
    expect(src).toContain('noticeTo({ kind: \'added\', added: r, root: c.root })');
    expect(src).toContain('onQuickStart={(profile) => (noticeTo({ kind: \'press\' }), quiet(quickStart(profile)))}');
    expect(src).toContain('onStudioPress={() => noticeTo({ kind: \'press\' })}');
    expect(src).toContain('onNoticeDismiss={() => noticeTo({ kind: \'dismiss\' })}');
    expect(src).toContain('if (!visible) noticeTo({ kind: \'leave\' })');
    expect(readFileSync(path.join(here, '..', 'CreativeStudio.tsx'), 'utf8')).toContain('onCreate={(input, doc) => (onPress?.(), act(');
  });
});

describe('one size, on the card and on the step line', () => {
  it('the install\'s step lines use the card\'s own size words, so 1,702,415,528 bytes reads the same in both', () => {
    const src = readFileSync(path.join(here, '..', '..', '..', '..', 'server', 'local-media', 'comfy-install.ts'), 'utf8');
    expect(src).toContain('import { sizeText } from \'../../shared/local-oneclick.js\';');
    expect(src).not.toMatch(/import \{[^}]*\bsizeText\b[^}]*\} from '\.\.\/local\/unpack\.js'/);
    expect(sizeText(1_702_415_528)).toBe('1.6 GiB');
    const html = draw({ finder: finder(found([]), { plan: PLAN, install: run() }) });
    expect(text(html)).toContain(`ComfyUI_windows_portable_amd.7z, ${sizeText(1_702_415_528)}, with its SHA-256.`);
    expect(text(draw({ finder: finder(found([]), { plan: PLAN }) }))).toContain(sizeText(1_702_415_528));
  });
});

describe('a crowded found list', () => {
  const many = (n: number, backups = 0) => [
    cand(OWNER),
    ...Array.from({ length: n - backups }, (_, i) => cand(`D:\\AI\\Comfy ${i + 1}\\ComfyUI_windows_portable`)),
    ...Array.from({ length: backups }, (_, i) => cand(`E:\\Backup ${i + 1}\\ComfyUI_windows_portable`, { backup: true })),
  ];

  it(`shows the first ${FOLD_AT} under the main offer and folds the rest behind "Show N more", backup copies last; the offer is unchanged`, () => {
    // the owner's PC: 19 found, the main offer and 18 others, two of them backup copies
    const html = draw({ finder: finder(found(many(18, 2))) });
    const t = text(html);
    expect(t).toContain('ComfyUI 0.42.1 found');
    expect(html).toMatch(/<button type="button" class="btn primary oc-go">Use this one<\/button>/);
    expect(t).toContain('Also found (18)');
    expect(html.match(/<li class="mf-cand/g)?.length).toBe(FOLD_AT);
    expect(html).toMatch(/<button type="button" class="ide-link mf-fold" aria-expanded="false">Show 13 more<\/button>/);
    expect(t).toContain('D:\\AI\\Comfy 5\\');
    expect(t).not.toContain('D:\\AI\\Comfy 6\\');
    expect(t).not.toContain('E:\\Backup');
  });

  it('keeps backup copies last whatever order they came in, and does not fold a short list', () => {
    const mixed = [cand(OWNER), cand('E:\\Backup 1\\ComfyUI_windows_portable', { backup: true }), ...Array.from({ length: 6 }, (_, i) => cand(`D:\\AI\\Comfy ${i + 1}\\ComfyUI_windows_portable`))];
    const t = text(draw({ finder: finder(found(mixed)) }));
    expect(t).toContain('Show 2 more');
    expect(t).not.toContain('E:\\Backup 1');
    const short = draw({ finder: finder(found(many(FOLD_AT))) });
    expect(short.match(/<li class="mf-cand/g)?.length).toBe(FOLD_AT);
    expect(short).not.toContain('mf-fold');
    // Setup's list folds the same way
    expect(text(draw({ hasInstalls: true, finder: finder(found(many(9))) }))).toContain('Show 5 more');
  });
});
