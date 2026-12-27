import fs from 'node:fs';
import path from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentActionInteraction, ComponentView } from '@shared/components';
import type { StudioResultBody } from '@shared/components-studio';
import type { StudioItem, StudioResultLive, StudioRunEvidence } from '@shared/local-media-studio';
import { managedApi } from '../managed-api';
import { StudioResultFace, type StudioResultFaceProps } from '../components/StudioResultFace';
import { GONE_WORDS, actCall, heldPress, keptReadDue, liveReadDue, pressAnswered, pressOutcome, variationsCall, type KeptRead, type LiveRead, type StudioView } from '../components/studio-model';
import { listSummary, sameView, stranded } from '../components/model';
import { ComponentRow } from '../components/ComponentRow';
import { studioDrafts } from '../../panels/media-modes';

vi.mock('../managed-api', () => ({ managedApi: { actComponent: vi.fn(async () => ({})), replyComponent: vi.fn(async () => ({})), component: vi.fn(), componentEvidence: vi.fn() }, sessionQuery: () => ({ refresh: () => undefined }) }));

/**
 * The Creative Studio result card (Phase 2, component 2, WP5, 2026-11-25): every state drawn from its face; the card driven
 * through its seams (the face's own handlers, the card's own calls), asserting the exact act and reply calls; when the live
 * view is read (never off-screen, never on a timer); one row redrawn on a new revision; a result never opens the
 * Components list or counts as a question.
 */
const T0 = Date.parse('2026-11-25T14:02:00.000Z');
const ID = '0b5e7f1c-1111-4222-8333-000000000abc', RUN = '3fa2c1d0';
const body = (more: Partial<StudioResultBody> = {}): StudioResultBody => ({ runId: RUN, recipe: 'z-image-turbo', recipeName: 'Z-Image Turbo', kind: 'image', requestedAt: new Date(T0).toISOString(), prompt: 'A red fox in fresh snow at sunrise.', settings: [{ label: 'Shape', value: 'Wide · 16:9' }, { label: 'Size', value: 'Large' }], madeBy: { by: 'agent' }, ...more });
const press = (more: Partial<ComponentActionInteraction>): ComponentActionInteraction => ({ id: 'press000001', kind: 'action', action: 'make-again', by: 'person', at: new Date(T0 + 60_000).toISOString(), text: 'Make again', status: 'done', ...more });
const view = (b: StudioResultBody = body(), more: Partial<ComponentView> = {}): StudioView => ({ schema: 1, id: ID, type: 'studio-result', v: 1, rev: 3, sessionId: 's1', origin: { kind: 'service', source: 'lattice' }, state: 'open', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), body: b, sources: {}, refs: [{ kind: 'studio-run', id: RUN }], interactions: [], text: 'Picture made with Z-Image Turbo', speech: 'A picture made with Z-Image Turbo in 9 seconds: A red fox in fresh snow at sunrise. You can ask the agent for variations, or make it again.', drawable: true, ...more } as StudioView);
const item = (more: Partial<StudioItem> = {}): StudioItem => ({ id: RUN, state: 'done', recipe: 'z-image-turbo', recipeName: 'Z-Image Turbo', kind: 'image', prompt: 'A red fox in fresh snow at sunrise.', values: { prompt: 'A red fox in fresh snow at sunrise.', shape: 'wide', size: 'large', seed: 7 }, shown: [{ id: 'shape', label: 'Shape', value: 'Wide · 16:9' }, { id: 'size', label: 'Size', value: 'Large' }, { id: 'seed', label: 'Seed', value: '7' }], requestedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + 9_000).toISOString(), seconds: 9, profileName: 'ComfyUI', files: [{ kind: 'image', filename: 'Z_00001_.png', path: 'F:\\C\\ComfyUI\\output\\studio\\Z_00001_.png', folder: 'F:\\C\\ComfyUI\\output\\studio', url: `/api/local-media/studio/results/${RUN}/file?i=0` }], ...more });
const read = (live: Partial<StudioResultLive> = {}): LiveRead => ({ kind: 'read', live: { item: item(), comfy: { state: 'running', profile: 'ComfyUI', port: 8188, line: 'ComfyUI is running' } as never, recipeReady: true, again: { ok: true }, share: { ok: true, project: 'Studio work' }, ...live } });
const evidence: StudioRunEvidence = { runId: RUN, recipe: 'z-image-turbo', recipeName: 'Z-Image Turbo', kind: 'image', prompt: 'A red fox in fresh snow at sunrise.', values: { prompt: 'A red fox in fresh snow at sunrise.', shape: 'wide', seed: 7 }, shown: [{ id: 'shape', label: 'Shape', value: 'Wide · 16:9' }], requestedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + 9_000).toISOString(), seconds: 9, profileName: 'ComfyUI', state: 'done', files: [{ index: 0, kind: 'image', filename: 'Z_00001_.png', path: 'F:\\C\\ComfyUI\\output\\studio\\Z_00001_.png' }] };
const face = (over: Partial<StudioResultFaceProps> = {}) => renderToStaticMarkup(createElement(StudioResultFace, { view: view(), agentName: 'Claude', live: read(), kept: { kind: 'none' }, note: '', ...over }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => `${text(m[2]!).trim()}${/ disabled=""/.test(m[1]!) ? ' (disabled)' : ''}`);
const ended = (state: 'done' | 'failed' | 'stopped', more: Partial<NonNullable<StudioResultBody['ended']>> = {}) => body({ ended: { state, endedAt: new Date(T0 + 9_000).toISOString(), seconds: 9, profileName: 'ComfyUI', path: 'F:\\C\\ComfyUI\\output\\studio\\Z_00001_.png', ...more } });

beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(T0 + 120_000); });
afterAll(() => { vi.useRealTimers(); });
beforeEach(() => { vi.mocked(managedApi.actComponent).mockClear(); vi.mocked(managedApi.replyComponent).mockClear(); });

describe('every state, drawn', () => {
  it('done: the Studio\'s own face, the path with Copy path, Make again as the one accent, and that it runs here', () => {
    const html = face({ view: view(ended('done')) });
    expect(html).toContain('<div class="srs-face"><img class="cs-media" src="/api/local-media/studio/results/3fa2c1d0/file?i=0"');
    expect(html).toContain('<p class="cs-made">Made in 9 s by Z-Image Turbo');
    expect(html).toContain('Copy path');
    expect(html.match(/class="btn primary"/g)).toHaveLength(1);
    expect(buttons(html)).toEqual(['Copy path', 'Make again', 'Share to Studio work', 'Use these settings again', 'Start from this picture', 'Ask for variations']);
    // a clock time, never "5 min ago" on a card that is not drawn again as time passes
    expect(html).toContain(`<p class="cs-made">Made in 9 s by Z-Image Turbo · ${new Date(T0 + 9_000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>`);
    expect(text(html)).not.toMatch(/\bago\b|just now/);
    expect(text(html)).toContain('Runs on this PC · the agent can’t click it');
    expect(text(html)).toContain('Asked for by Claude');
    expect(html).toContain('>Done</span>');
    expect(html).toContain('A picture made with Z-Image Turbo in 9 seconds');
  });
  it('being made: the time it was asked for and no clock, Cancel, and no Share', () => {
    const html = face({ live: read({ item: item({ state: 'running', endedAt: undefined, seconds: undefined, files: [] }), again: { ok: false, why: 'Something is being made now; click Make again once it is done.', openStudio: false } }) });
    expect(text(html)).toContain(`Being made since ${new Date(T0).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
    expect(html).not.toMatch(/role="timer"|left\.|minutes left/);
    expect(buttons(html)).toEqual(['Make again (disabled)', 'Cancel', 'Use these settings again', 'Ask for variations']);
    expect(text(html)).toContain('Something is being made now');
    expect(html).toContain('>Being made</span>');
  });
  it('failed and stopped: the Studio\'s own words', () => {
    const failed = face({ view: view(ended('failed', { failure: 'torch.OutOfMemoryError: out of memory' })), live: read({ item: item({ state: 'failed', failure: 'torch.OutOfMemoryError: out of memory', files: [] }) }) });
    expect(text(failed)).toContain('The graphics card ran out of memory.');
    expect(text(failed)).toContain('A shorter length or a smaller size needs less.');
    expect(failed).toContain('>Failed</span>');
    const stopped = face({ view: view(ended('stopped')), live: read({ item: item({ state: 'stopped', detail: 'Cancelled.', files: [] }) }) });
    expect(text(stopped)).toContain('Cancelled.');
    expect(stopped).toContain('>Stopped</span>');
  });
  it('kept record: drawn from what was kept, the saved path with Copy path, no picture, no Cancel or Share', () => {
    const html = face({ view: view(ended('done'), { evidence: [{ id: 'e1', kind: 'studio-run', at: new Date(T0).toISOString(), bytes: 900 }] }), live: read({ item: undefined }), kept: { kind: 'read', value: evidence } });
    expect(text(html)).toContain('Creative Studio no longer has this run: it was removed from its gallery, or is older than the newest 200 it keeps.');
    expect(html).not.toContain('<img');
    expect(html).toContain('<code>F:\\<wbr/>C\\<wbr/>ComfyUI\\<wbr/>output\\<wbr/>studio\\<wbr/>Z_00001_.png</code>');
    expect(buttons(html)).toEqual(['Copy path', 'Make again', 'Use these settings again', 'Ask for variations']);
    expect(html).toContain('>Kept record</span>');
    // its kept record unreadable: said so, the card's own words still shown
    const bad = face({ view: view(ended('done')), live: read({ item: undefined }), kept: { kind: 'failed' } });
    expect(text(bad)).toContain('The kept record of this result could not be read.');
    expect(text(bad)).toContain('“A red fox in fresh snow at sunrise.”');
  });
  it('file gone: the Studio\'s own missing file in the picture\'s place', () => {
    const html = face({ view: view(ended('done')), live: read({ item: item({ files: [{ kind: 'image', filename: 'Z_00001_.png', path: 'F:\\C\\ComfyUI\\output\\studio\\Z_00001_.png', missing: 'The file is not there now.' }] }) }) });
    expect(html).toContain('cs-media cs-missing');
    expect(text(html)).toContain('The file is not there now.');
    expect(buttons(html)).not.toContain('Start from this picture');
  });
  it('module off: the card\'s own words and kept record, every press disarmed with the module\'s sentence', () => {
    const html = face({ view: view(ended('done')), live: { kind: 'off' }, kept: { kind: 'read', value: evidence } });
    expect(text(html)).toContain('Image and video is off. Turn it on in Settings to use this.');
    expect(buttons(html)).toEqual(['Copy path', 'Make again (disabled)', 'Ask for variations']);
    expect(html).toContain('>Switched off</span>');
  });
  it('Make again disarmed: its reason in words, and Open in Creative Studio when the Studio\'s Create does it', () => {
    const html = face({ view: view(ended('done')), live: read({ again: { ok: false, why: 'ComfyUI is not running. Open Creative Studio, where Create starts it.', openStudio: true } }) });
    expect(buttons(html)).toContain('Make again (disabled)');
    expect(text(html)).toContain('ComfyUI is not running. Open Creative Studio, where Create starts it.');
    expect(buttons(html)).toContain('Open in Creative Studio');
  });
  it('changed since: what changed, in Lattice\'s words, beside the run', () => {
    const html = face({ view: view(ended('done', {}), {}), live: read() }).replace('', '');
    expect(html).not.toContain('srs-notice');
    const changed = face({ view: view({ ...ended('done'), notice: 'Z-Image Turbo is no longer a model of Creative Studio, so this cannot be made again.' }) });
    expect(changed).toContain('<p class="srs-notice" role="note">Z-Image Turbo is no longer a model of Creative Studio, so this cannot be made again.</p>');
    expect(changed).toContain('<img class="cs-media"');
  });
  it('a press a restart cut off: Make again points to the gallery; Cancel and Share say press again', () => {
    const again = face({ view: view(ended('done'), { interactions: [press({ status: 'recorded' })] }) });
    expect(text(again)).toContain('Lattice Aspect stopped while Make again was being done. Creative Studio\'s gallery shows whether a new run started.');
    const cancel = face({ view: view(body(), { interactions: [press({ action: 'cancel', text: 'Cancel', status: 'recorded' })] }), live: read({ item: item({ state: 'running', files: [] }) }) });
    expect(text(cancel)).toContain('Lattice Aspect stopped while Cancel was being done. Press it again.');
    // one running in this process: being done, every press locked
    const running = face({ view: view(ended('done'), { interactions: [press({ status: 'recorded' })], acting: 'press000001' }) });
    expect(text(running)).toContain('Make again: being done…');
    expect(buttons(running).filter((b) => /Make again|Share/.test(b))).toEqual(['Make again (disabled)', 'Share to Studio work (disabled)']);
    // and what a done or refused press made
    expect(text(face({ view: view(ended('done'), { interactions: [press({ outcome: { runId: '9abcdef0', cardId: ID } })] }) }))).toContain('Made again as run 9abcdef0: its card is below.');
    expect(text(face({ view: view(ended('done'), { interactions: [press({ action: 'share', status: 'refused', reason: 'This conversation is not in a shared project.' })] }) }))).toContain('Share to project was refused: This conversation is not in a shared project.');
  });
  it('a conversation that cannot send: read only, with its reason', () => {
    const html = face({ view: view(ended('done')), blocked: 'This conversation is archived.' });
    expect(buttons(html).filter((b) => /Make again|Share|Ask/.test(b))).toEqual(['Make again (disabled)', 'Share to Studio work (disabled)', 'Ask for variations (disabled)']);
    expect(text(html)).toContain('This conversation is archived.');
  });
  it('offers Share only when the live view says it can go here, named by the project', () => {
    const none = face({ view: view(ended('done')), live: read({ share: undefined }) });
    expect(buttons(none).some((b) => b.startsWith('Share'))).toBe(false);
    const refused = face({ view: view(ended('done')), live: read({ share: { ok: false, why: 'This conversation is not in a shared project.' } }) });
    expect(buttons(refused).some((b) => b.startsWith('Share'))).toBe(false);
  });
  it('a run Creative Studio no longer had, with no kept record: how it ended is not known, never a failure', () => {
    const gone = body({ ended: { state: 'failed', endedAt: new Date(T0).toISOString(), failure: GONE_WORDS } });
    for (const live of [read({ item: undefined }), { kind: 'unread' } as LiveRead]) {
      const html = face({ view: view(gone), live });
      expect(html).toContain('>Not known</span>');
      expect(html).toContain(`<p class="srs-line srs-unknown">${GONE_WORDS}</p>`);
      expect(html).not.toMatch(/Failed|did not finish|ran out|srs-headline/);
    }
  });
  it('Make again is not pressed by Enter and takes no focus by itself', () => {
    const b = hosts(StudioResultFace({ view: view(ended('done')), agentName: 'Claude', live: read(), kept: { kind: 'none' }, note: '' })).find((h) => h.type === 'button' && label(h) === 'Make again')!;
    let prevented = false;
    (b.props.onKeyDown as (e: unknown) => void)({ key: 'Enter', preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    expect(b.props.autoFocus).toBeUndefined();
  });
  it('made again from another card says so, and a video is shown paused with its controls, never playing by itself', () => {
    const html = face({ view: view(body({ kind: 'video', madeBy: { by: 'again', from: '0b5e7f1c-1111-4222-8333-000000000001' }, ended: { state: 'done', endedAt: new Date(T0).toISOString(), seconds: 60 } })), live: read({ item: item({ kind: 'video', files: [{ kind: 'video', filename: 'H3.mp4', url: '/v.mp4', path: 'F:\\v.mp4' }] }) }) });
    expect(text(html)).toContain('Made again from another card');
    expect(html).toContain('<video class="cs-media" src="/v.mp4#t=0.1" controls="" muted="" playsInline="" preload="metadata"');
    expect(html).not.toMatch(/autoPlay|autoplay/);
  });
});

type Host = { type: string; props: Record<string, unknown> };
function hosts(node: ReactNode, out: Host[] = []): Host[] {
  if (Array.isArray(node)) { for (const n of node) hosts(n as ReactNode, out); return out; }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown> & { children?: ReactNode }>;
  if (typeof el.type === 'function') return hosts((el.type as (p: unknown) => ReactNode)(el.props), out);
  if (typeof el.type === 'string') out.push({ type: el.type, props: el.props });
  if (typeof el.type !== 'object') hosts(el.props.children, out);
  return out;
}
const label = (h: Host): string => { const t = (n: unknown): string => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(t).join('') : isValidElement(n) ? t((n.props as { children?: unknown }).children) : ''); return t(h.props.children).trim(); };

describe('the card driven through its handlers', () => {
  /** What StudioResultCard wires: each press through the act route, Ask for variations through the reply route, one id each. */
  function drive(first: StudioView, live: LiveRead = read()) {
    let v = first;
    let note = '', ids = 0;
    const mint = () => `press${String(++ids).padStart(6, '0')}`;
    let held: Record<string, string> = {};
    const press = (action: string) => { const p = heldPress(held, action, mint); held = p.held; return p.id; };
    const props = (): StudioResultFaceProps => ({ view: v, agentName: 'Claude', live, kept: { kind: 'none' }, note,
      onAct: (a) => { void managedApi.actComponent('s1', v.id, actCall(v, a, press(a))); },
      onVariations: () => { void managedApi.replyComponent('s1', v.id, variationsCall(v, note, press('variations'))); },
      onNote: (n) => { note = n; } });
    const draw = () => hosts(StudioResultFace(props()));
    return {
      click: (name: string) => { const b = draw().find((h) => h.type === 'button' && label(h) === name); if (!b) throw Error(`no ${name}`); (b.props.onClick as () => void)(); },
      type: (value: string) => { const i = draw().find((h) => h.type === 'input' && String(h.props.id).startsWith('srs-note-')); (i!.props.onChange as (e: unknown) => void)({ currentTarget: { value } }); },
      /** The service answered the newest press of this action (an outcome or a refusal). */
      answered: (action: string) => { held = pressAnswered(held, action); },
      /** A newer revision of the record arrives (a refresh, the run's end). */
      revise: (rev: number) => { v = { ...v, rev } as StudioView; },
    };
  }
  it('keeps one click id per action until the service answered it, whatever the revision does meanwhile (review M1)', () => {
    const card = drive(view(ended('done')));
    card.click('Make again');
    expect(managedApi.actComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 3, interactionId: 'press000001', action: 'make-again' });
    // the answer was lost; a refresh brings the record two revisions on; the retry is the same press
    card.revise(4); card.revise(5);
    card.click('Make again');
    expect(managedApi.actComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 5, interactionId: 'press000001', action: 'make-again' });
    // once the service answered it, the next press is a new one; other actions keep their own ids meanwhile
    card.answered('make-again');
    card.click('Make again');
    expect(managedApi.actComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 5, interactionId: 'press000002', action: 'make-again' });
    card.click('Ask for variations'); card.revise(6); card.click('Ask for variations');
    expect(vi.mocked(managedApi.replyComponent).mock.calls.map((c) => (c[2] as { interactionId: string }).interactionId)).toEqual(['press000003', 'press000003']);
  });
  it('Make again, Cancel and Share each send exactly { rev, interactionId, action } through the act route', () => {
    const v = view(ended('done')), card = drive(v);
    card.click('Make again');
    expect(managedApi.actComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 3, interactionId: 'press000001', action: 'make-again' });
    // a retry of the same press (its answer lost) is the same press to the service
    card.click('Make again');
    expect(managedApi.actComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 3, interactionId: 'press000001', action: 'make-again' });
    card.answered('make-again'); card.click('Share to Studio work');
    expect(managedApi.actComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 3, interactionId: 'press000002', action: 'share' });
    const making = drive(view(body()), read({ item: item({ state: 'running', files: [] }) }));
    making.click('Cancel');
    expect(managedApi.actComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 3, interactionId: 'press000001', action: 'cancel' });
  });
  it('Ask for variations sends the person\'s note, or nothing of theirs, through the reply route', () => {
    const card = drive(view(ended('done')));
    card.click('Ask for variations');
    expect(managedApi.replyComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 3, interactionId: 'press000001', reply: 'variations', value: {} });
    card.answered('variations'); card.type('  warmer light  '); card.click('Ask for variations');
    expect(managedApi.replyComponent).toHaveBeenLastCalledWith('s1', ID, { rev: 3, interactionId: 'press000002', reply: 'variations', value: { note: 'warmer light' } });
  });
  it('reads a refusal plainly, adopting the record it carries', () => {
    const current = view(ended('done'), { rev: 4 });
    expect(pressOutcome({ status: 409, code: 'STALE', message: 'stale', payload: { current } })).toEqual({ view: current, message: 'This result changed since it was shown. Check it, then click again.', keepPress: false });
    expect(pressOutcome({ message: 'Failed to fetch' })).toMatchObject({ keepPress: true });
    expect(pressOutcome({ status: 404, code: 'MODULE_OFF', message: 'off' }).message).toBe('Image and video is off. Turn it on in Settings to use this.');
  });
});

describe('when the card reads anything', () => {
  it('reads the live view only while shown: once, and again for a newer revision, never on a timer', () => {
    expect(liveReadDue(false, -1, 3)).toBe(false);
    expect(liveReadDue(true, -1, 3)).toBe(true);
    expect(liveReadDue(true, 3, 3)).toBe(false);
    expect(liveReadDue(true, 3, 4)).toBe(true);
    expect(liveReadDue(false, 3, 4)).toBe(false);
    const src = fs.readFileSync(path.join(__dirname, '..', 'components', 'StudioResultCard.tsx'), 'utf8');
    for (const timer of ['setInterval(', 'setTimeout(', 'requestAnimationFrame(']) expect(src.includes(timer), timer).toBe(false);
  });
  it('reads the kept record only when Creative Studio no longer has the run or the module is off, and the record names one', () => {
    const v = view(ended('done'), { evidence: [{ id: 'e1', kind: 'studio-run', at: new Date(T0).toISOString(), bytes: 900 }] }), unread: KeptRead = { kind: 'unread' };
    expect(keptReadDue(v, read(), unread)).toBe(false);
    expect(keptReadDue(v, read({ item: undefined }), unread)).toBe(true);
    expect(keptReadDue(v, { kind: 'off' }, unread)).toBe(true);
    expect(keptReadDue(v, { kind: 'unread' }, unread)).toBe(false);
    expect(keptReadDue(view(ended('done')), read({ item: undefined }), unread)).toBe(false);
    expect(keptReadDue(v, read({ item: undefined }), { kind: 'read', value: evidence })).toBe(false);
  });
  it('redraws only the row whose record changed', () => {
    const a = view(ended('done')), b = { ...view(ended('done')), id: '0b5e7f1c-1111-4222-8333-000000000def' } as StudioView;
    const next = [{ ...a }, { ...b, rev: 4 }];
    expect([a, b].map((old, i) => sameView(old, next[i]))).toEqual([true, false]);
  });
});

describe('a result is not a question', () => {
  it('never opens the Components list, and is counted by its own kind', () => {
    const r = view(ended('done'));
    expect(stranded([r], new Set())).toEqual([]);
    expect(listSummary(2, [r, { ...r, id: 'x' } as StudioView])).toBe('2 Creative Studio results in this conversation');
  });
  it('a row whose record is gone names its kind', () => {
    const html = renderToStaticMarkup(createElement(ComponentRow, { componentId: ID, sessionId: 's1', view: undefined, agentName: 'Claude', onPutBackText: () => undefined, type: 'studio-result' }));
    expect(html).toContain('Loading the Creative Studio result…');
  });
});

describe('the Studio filled in from a card', () => {
  it('a draft waits for the Studio with a new count each time, and starts nothing', () => {
    const seen: number[] = [];
    const stop = studioDrafts.subscribe(() => seen.push(studioDrafts.current()!.n));
    const first = studioDrafts.ask({ recipe: 'z-image-turbo', values: { prompt: 'x' } });
    const second = studioDrafts.ask({ start: { result: RUN, index: 0, url: '/a.png' } });
    stop();
    expect(second.n).toBe(first.n + 1);
    expect(seen).toEqual([first.n, second.n]);
    expect(studioDrafts.current()).toEqual(second);
  });
});
