import { beforeEach, describe, expect, it, vi } from 'vitest';
import { builtinRecords, builtinRevision, builtinTheme, compileTheme, type ThemeAssignments, type ThemeBinding, type ThemesPayload } from '@shared/themes';

const api = vi.hoisted(() => ({ load: vi.fn(), legacy: vi.fn() }));
vi.mock('../api', () => ({ themesApi: api }));

/** A document as the theme host uses one: a root with inline properties, attributes and a dataset, and two meta tags. */
function fakeDoc() {
  const props = new Map<string, string>();
  const attrs = new Map<string, string>();
  const style = {
    colorScheme: '',
    setProperty: (k: string, v: string) => void props.set(k, v),
    getPropertyValue: (k: string) => props.get(k) ?? '',
    removeProperty: (k: string) => void props.delete(k),
  };
  const dataset = new Proxy({} as Record<string, string>, {
    get: (_t, k: string) => attrs.get(`data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`),
    set: (_t, k: string, v: string) => (attrs.set(`data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, v), true),
    deleteProperty: (_t, k: string) => (attrs.delete(`data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`), true),
  });
  const frames: Array<() => void> = [];
  const doc = {
    documentElement: { style, dataset, getAttribute: (k: string) => attrs.get(k) ?? null, setAttribute: (k: string, v: string) => void attrs.set(k, v), removeAttribute: (k: string) => void attrs.delete(k) },
    querySelector: () => null,
    defaultView: { requestAnimationFrame: (f: () => void) => frames.push(f), cancelAnimationFrame: () => undefined },
    visibilityState: 'visible',
    addEventListener: () => undefined,
  };
  return { doc: doc as unknown as Document, props, attrs, flush: () => { for (const f of frames.splice(0)) f(); } };
}

const ref = (id: string) => ({ themeId: id, revision: builtinRevision(builtinTheme(id)!) });
const fixed = (id: string): ThemeBinding => ({ mode: 'fixed', ref: ref(id) });
const payload = (a: Partial<ThemeAssignments> = {}, profile = 'desktop'): ThemesPayload => ({ schemaVersion: 1, themes: builtinRecords(), assignments: { rev: 1, workspaces: {}, clients: {}, ...a }, profile });
const accentOf = (id: string) => compileTheme(builtinTheme(id)!.appearance).vars['--th-accent-base']!;

let store: Map<string, string>;
let session: Map<string, string>;
let darkListeners: Array<(e: { matches: boolean }) => void>;
let main: ReturnType<typeof fakeDoc>;
async function fresh(search = '') {
  vi.resetModules();
  store = new Map();
  session = new Map();
  darkListeners = [];
  main = fakeDoc();
  const storage = (m: Map<string, string>) => ({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) });
  vi.stubGlobal('document', main.doc);
  vi.stubGlobal('window', {
    localStorage: storage(store), sessionStorage: storage(session), location: { search }, document: main.doc,
    matchMedia: (q: string) => ({ matches: q.includes('dark'), addEventListener: (_: string, f: (e: { matches: boolean }) => void) => { if (q.includes('dark')) darkListeners.push(f); } }),
  });
  api.load.mockReset();
  api.legacy.mockReset();
  return import('../runtime');
}
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => vi.unstubAllGlobals());

describe('the theme host', () => {
  it('shows each document its own workspace’s theme, and a new default only where nothing nearer is chosen', async () => {
    const { themeHosts, useThemes } = await fresh();
    api.load.mockResolvedValue(payload({ app: fixed('ember'), workspaces: { 'ws-a': fixed('constellation') } }));
    themeHosts.start('main', () => 'ws-b');
    const other = fakeDoc();
    themeHosts.attach(other.doc, 'window', () => 'ws-a');
    await settle();
    expect(main.props.get('--th-accent-base')).toBe(accentOf('ember'));
    expect(main.attrs.get('data-identity')).toBe('ember');
    expect(other.props.get('--th-accent-base')).toBe(accentOf('constellation'));
    expect(other.attrs.get('data-identity')).toBe('constellation');
    // the application default changes: the inheriting document follows with no reload, the workspace's own choice stays
    useThemes.getState().setPayload(payload({ rev: 2, app: fixed('paper'), workspaces: { 'ws-a': fixed('constellation') } }));
    expect(main.props.get('--th-accent-base')).toBe(accentOf('paper'));
    expect(main.attrs.get('data-theme')).toBe('light');
    expect(main.doc.documentElement.style.colorScheme).toBe('light');
    expect(other.props.get('--th-accent-base')).toBe(accentOf('constellation'));
    expect(themeHosts.of(other.doc)!.view.resolved).toMatchObject({ source: 'workspace', masked: ['app'] });
  });

  it('previews in one document only, saves nothing, and leaves the preview for the newest committed choice', async () => {
    const { themeHosts, useThemes } = await fresh();
    api.load.mockResolvedValue(payload({ app: fixed('ember') }));
    const host = themeHosts.start('main', () => 'ws-a');
    const other = fakeDoc();
    themeHosts.attach(other.doc, 'window', () => 'ws-b');
    await settle();
    const calls = api.load.mock.calls.length;
    const owner = {};
    const draft = { ...builtinTheme('paper')!.appearance, values: { ...builtinTheme('paper')!.appearance.values, 'accent.base': '#0a7d55' } };
    // a slider drag: many updates in one frame are one write
    for (let i = 0; i < 40; i++) host.setPreview(draft, owner);
    expect(main.props.get('--th-accent-base')).toBe(accentOf('ember'));
    main.flush();
    expect(main.props.get('--th-accent-base')).toBe('#0a7d55');
    expect(host.view.previewing).toBe(true);
    expect(other.props.get('--th-accent-base')).toBe(accentOf('ember'));
    expect(api.load.mock.calls.length).toBe(calls);
    // the boot cache holds only what was committed
    expect(JSON.parse(store.get('aos.theme.boot')!).ref).toEqual(ref('ember'));
    // another window commits a new default during the preview: the preview stays, and leaving it shows the new choice
    useThemes.getState().setPayload(payload({ rev: 2, app: fixed('contrast') }));
    expect(main.props.get('--th-accent-base')).toBe('#0a7d55');
    expect(other.props.get('--th-accent-base')).toBe(accentOf('contrast'));
    host.clearPreview({});
    expect(host.view.previewing).toBe(true);
    host.clearPreview(owner);
    expect(main.props.get('--th-accent-base')).toBe(accentOf('contrast'));
    expect(host.view.previewing).toBe(false);
  });

  it('gives a window opened during a preview its own workspace’s committed theme, never the preview', async () => {
    const { themeHosts } = await fresh();
    api.load.mockResolvedValue(payload({ workspaces: { 'ws-a': fixed('ember') } }));
    const host = themeHosts.start('main', () => 'ws-a');
    await settle();
    host.setPreview(builtinTheme('paper')!.appearance, {});
    main.flush();
    const pop = fakeDoc();
    themeHosts.attach(pop.doc, 'popout', () => 'ws-a');
    expect(pop.props.get('--th-accent-base')).toBe(accentOf('ember'));
    expect(pop.attrs.get('data-theme')).toBe('dark');
    expect(main.attrs.get('data-theme')).toBe('light');
    // closing the document ends what it showed: nothing is left subscribed
    themeHosts.detach(main.doc);
    expect(host.detached).toBe(true);
    expect(host.previewOwner).toBeUndefined();
  });

  it('shows Signal for a saved revision that is gone, says so, and does not ask again and again', async () => {
    const { themeHosts } = await fresh();
    api.load.mockResolvedValue(payload({ app: { mode: 'fixed', ref: { themeId: 't-gone', revision: 'r-gone' } } }));
    const host = themeHosts.start('main', () => null);
    await settle();
    await settle();
    expect(host.view.missing).toBe(true);
    expect(host.view.resolved.ref.themeId).toBe('t-gone');
    expect(main.props.get('--th-accent-base')).toBe(accentOf('signal'));
    expect(api.load).toHaveBeenCalledTimes(1);
  });

  it('keeps the last committed appearance when the service cannot be reached, and still previews', async () => {
    const { themeHosts, useThemes } = await fresh();
    const paper = compileTheme(builtinTheme('paper')!.appearance);
    store.set('aos.theme.boot', JSON.stringify({ v: 1, schema: 1, kind: paper.kind, motif: paper.motif, material: paper.material, vars: paper.vars, ref: ref('paper'), source: 'app', reduced: false }));
    api.load.mockRejectedValue(new Error('offline'));
    const host = themeHosts.start('main', () => null);
    await settle();
    expect(useThemes.getState().status).toBe('offline');
    expect(useThemes.getState().problem).toBe('offline');
    expect(main.props.get('--th-accent-base')).toBe(accentOf('paper'));
    expect(main.attrs.get('data-theme')).toBe('light');
    expect(api.load).toHaveBeenCalledTimes(1);
    host.setPreview(builtinTheme('ember')!.appearance, {});
    main.flush();
    expect(main.props.get('--th-accent-base')).toBe(accentOf('ember'));
  });

  it('reports the cached committed appearance as its view before the service answers, so renderers agree with the screen', async () => {
    const { themeHosts } = await fresh();
    const paperLook = builtinTheme('paper')!.appearance;
    const paper = compileTheme(paperLook);
    store.set('aos.theme.boot', JSON.stringify({ v: 1, schema: 1, kind: paper.kind, motif: paper.motif, material: paper.material, vars: paper.vars, ref: ref('paper'), source: 'app', reduced: false, appearance: paperLook }));
    let answer!: (p: ThemesPayload) => void;
    api.load.mockReturnValue(new Promise<ThemesPayload>((r) => { answer = r; }));
    const host = themeHosts.start('main', () => null);
    expect(host.view.compiled.kind).toBe('light');
    expect(host.view.compiled.vars).toEqual(paper.vars);
    expect(host.view.resolved).toMatchObject({ ref: ref('paper'), source: 'app' });
    expect(main.props.get('--th-accent-base')).toBe(accentOf('paper'));
    // the service answers with another choice: the view and the screen follow it, and the cache keeps the appearance
    answer(payload({ app: fixed('ember') }));
    await settle();
    expect(host.view.compiled.kind).toBe('dark');
    expect(main.props.get('--th-accent-base')).toBe(accentOf('ember'));
    expect(JSON.parse(store.get('aos.theme.boot')!).appearance).toEqual(builtinTheme('ember')!.appearance);
  });

  it('uses a cache with no usable appearance for the paint only, and keeps the view on Signal until the service answers', async () => {
    const { checkBootCache } = await import('../boot');
    const paper = compileTheme(builtinTheme('paper')!.appearance);
    const base = { v: 1, schema: 1, kind: paper.kind, motif: paper.motif, material: paper.material, vars: paper.vars, ref: ref('paper'), source: 'app', reduced: false };
    expect(checkBootCache({ ...base, appearance: { schema: 1, kind: 'light', motif: 'none', values: { 'surface.stage': 'url(x)' } } })?.appearance).toBeUndefined();
    expect(checkBootCache({ ...base, appearance: builtinTheme('signal')!.appearance })?.appearance).toBeUndefined(); // dark look, light paint
    expect(checkBootCache({ ...base, appearance: builtinTheme('paper')!.appearance })?.appearance).toEqual(builtinTheme('paper')!.appearance);
    const { themeHosts } = await fresh();
    store.set('aos.theme.boot', JSON.stringify(base));
    api.load.mockReturnValue(new Promise(() => undefined));
    const host = themeHosts.start('main', () => null);
    expect(main.props.get('--th-accent-base')).toBe(accentOf('paper'));
    expect(host.view.compiled.kind).toBe('dark');
  });

  it('follows the system’s light or dark with the two themes that binding names, as it changes', async () => {
    const { themeHosts } = await fresh();
    api.load.mockResolvedValue(payload({ app: { mode: 'system', dark: ref('contrast'), light: ref('paper') } }));
    themeHosts.start('main', () => null);
    await settle();
    expect(main.props.get('--th-accent-base')).toBe(accentOf('contrast'));
    for (const f of darkListeners) f({ matches: false });
    expect(main.props.get('--th-accent-base')).toBe(accentOf('paper'));
    expect(main.attrs.get('data-theme')).toBe('light');
  });

  it('makes every document opaque when the owner reduces transparency, and keeps that choice out of the theme', async () => {
    const { themeHosts, useThemes } = await fresh();
    api.load.mockResolvedValue(payload());
    const host = themeHosts.start('main', () => null);
    await settle();
    expect(main.props.get('--th-panel-a')).toBe('0.72');
    expect(main.attrs.get('data-material')).toBe('glass');
    useThemes.getState().setReduce('on');
    expect(main.props.get('--th-panel-a')).toBe('1');
    expect(main.props.get('--th-blur')).toBe('0px');
    expect(main.attrs.get('data-material')).toBe('solid');
    expect(store.get('aos.theme.reduce-transparency')).toBe('on');
    expect(host.view.compiled.resolved.appearance).toEqual(builtinTheme('signal')!.appearance);
  });
});

describe('before the first paint', () => {
  it('applies the cached committed appearance, and refuses a cache that was tampered with', async () => {
    const { checkBootCache } = await import('../boot');
    const c = compileTheme(builtinTheme('ember')!.appearance);
    const good = { v: 1, schema: 1, kind: c.kind, motif: c.motif, material: c.material, vars: c.vars, ref: ref('ember'), source: 'client', reduced: false };
    expect(checkBootCache(good)).not.toBeNull();
    expect(checkBootCache({ ...good, vars: { ...c.vars, '--th-surface-stage': 'url(https://x.example/a.png)' } })).toBeNull();
    expect(checkBootCache({ ...good, vars: { ...c.vars, '--th-x': '#000; } body { display: none' } })).toBeNull();
    expect(checkBootCache({ ...good, vars: { ...c.vars, 'background': '#000' } })).toBeNull();
    expect(checkBootCache({ ...good, schema: 2 })).toBeNull();
    expect(checkBootCache({ ...good, motif: 'fireworks' })).toBeNull();
    expect(checkBootCache('x')).toBeNull();
  });

  it('shows Signal under ?theme=safe whatever is cached or saved, and keeps it for the tab until it is left', async () => {
    const { themeHosts, useThemes } = await fresh('?theme=safe');
    const paper = compileTheme(builtinTheme('paper')!.appearance);
    store.set('aos.theme.boot', JSON.stringify({ v: 1, schema: 1, kind: paper.kind, motif: paper.motif, material: paper.material, vars: paper.vars, ref: ref('paper'), source: 'app', reduced: false }));
    api.load.mockResolvedValue(payload({ app: fixed('paper') }));
    themeHosts.start('main', () => null);
    await settle();
    expect(useThemes.getState().boot.safe).toBe(true);
    expect(main.props.get('--th-accent-base')).toBe(accentOf('signal'));
    expect(main.attrs.get('data-theme-safe')).toBe('');
    expect(session.get('aos.theme.safe')).toBe('1');
    // nothing saved was changed by looking: the cache still names Paper
    expect(JSON.parse(store.get('aos.theme.boot')!).ref).toEqual(ref('paper'));
    themeHosts.leaveSafe();
    expect(main.props.get('--th-accent-base')).toBe(accentOf('paper'));
    expect(session.has('aos.theme.safe')).toBe(false);
  });

  it('shows a preview started under the safe appearance, and the safe appearance again when it ends', async () => {
    const { themeHosts } = await fresh('?theme=safe');
    api.load.mockResolvedValue(payload({ app: fixed('paper') }));
    const host = themeHosts.start('main', () => null);
    await settle();
    const owner = {};
    host.setPreview(builtinTheme('ember')!.appearance, owner);
    main.flush();
    // it used to stay Signal under a strip that said "Previewing"
    expect(main.props.get('--th-accent-base')).toBe(accentOf('ember'));
    host.clearPreview(owner);
    expect(main.props.get('--th-accent-base')).toBe(accentOf('signal'));
  });

  it('hands this browser’s old identity choice to the service once, and keeps a choice that was not applied', async () => {
    const { themeHosts, useThemes } = await fresh();
    store.set('aos.identity', 'ember');
    api.load.mockResolvedValue(payload());
    api.legacy.mockResolvedValue({ outcome: 'kept', state: payload({ clients: { desktop: fixed('paper') } }) });
    themeHosts.start('main', () => null);
    // no cache yet: the browser keeps seeing what it had picked until the service has been asked
    expect(main.props.get('--th-accent-base')).toBe(accentOf('ember'));
    await settle();
    await settle();
    expect(api.legacy).toHaveBeenCalledTimes(1);
    expect(api.legacy).toHaveBeenCalledWith({ identity: 'ember' });
    expect(useThemes.getState().legacyKept).toBe('ember');
    expect(main.props.get('--th-accent-base')).toBe(accentOf('paper'));
    // the old key is left where it was, and the service is not asked again
    expect(store.get('aos.identity')).toBe('ember');
    expect(store.get('aos.theme.legacy')).toBe('kept:ember');
  });
});
