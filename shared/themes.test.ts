import { describe, expect, it } from 'vitest';
import {
  BUILTIN_THEMES, THEME_FILE_MAX_BYTES, THEME_SCHEMA, TOKENS, builtinRecords, builtinRevision, builtinTheme, checkAppearance, compileTheme, contrast, cssName,
  exportThemeFile, over, parseColor, parseThemeFile, repairContrast, resolveBinding, resolveTheme, themeFindings, toHex, usesOf,
  type ThemeAppearance, type ThemeAssignments,
} from './themes.js';

const signal = builtinTheme('signal')!.appearance;
const paper = builtinTheme('paper')!.appearance;
const withValues = (a: ThemeAppearance, values: Record<string, string | number>): ThemeAppearance => ({ ...a, values: { ...a.values, ...values } });
const ref = (themeId: string) => ({ themeId, revision: builtinRevision(builtinTheme(themeId)!) });

describe('the built-in themes', () => {
  it('are valid themes that check back to themselves', () => {
    for (const b of BUILTIN_THEMES) {
      const checked = checkAppearance(JSON.parse(JSON.stringify(b.appearance)));
      expect(checked.ok, b.id).toBe(true);
      if (checked.ok) expect(checked.value).toEqual(b.appearance);
    }
  });

  it('pass every text and control check on the surfaces they are drawn on', () => {
    for (const b of BUILTIN_THEMES) {
      const failing = themeFindings(b.appearance).filter((f) => !f.pass).map((f) => `${f.label} ${f.ratio} < ${f.need}`);
      expect(failing, b.id).toEqual([]);
      // and with the owner's Reduce transparency on, where every material is opaque
      expect(themeFindings(b.appearance, { reduceTransparency: true }).filter((f) => !f.pass).map((f) => f.label), `${b.id} opaque`).toEqual([]);
    }
  });

  it('are addressed by content: a changed value is another revision, the same values the same one', () => {
    const b = builtinTheme('signal')!;
    expect(builtinRevision(b)).toBe(builtinRevision({ ...b, appearance: JSON.parse(JSON.stringify(b.appearance)) }));
    expect(builtinRevision({ ...b, appearance: withValues(b.appearance, { 'accent.base': '#a970fe' }) })).not.toBe(builtinRevision(b));
    // the order the values were written in is not content
    const reordered = { ...b.appearance, values: Object.fromEntries(Object.entries(b.appearance.values).reverse()) };
    expect(builtinRevision({ ...b, appearance: reordered })).toBe(builtinRevision(b));
    expect(new Set(BUILTIN_THEMES.map(builtinRevision)).size).toBe(BUILTIN_THEMES.length);
  });

  it('keep Signal the violet on black glass the stylesheets drew', () => {
    const c = compileTheme(signal);
    expect(c.vars['--th-accent-base-rgb']).toBe('169 112 255');
    expect(c.vars['--th-accent-hi-rgb']).toBe('212 184 255');
    expect(c.vars['--th-text-primary']).toBe('#f7f5fb');
    expect(c.vars['--th-panel-a']).toBe('0.72');
    expect(c.vars['--th-blur']).toBe('28px');
    expect(c.vars['--th-shape-panel']).toBe('14px');
    expect(c.vars['--th-shade-k']).toBe('1');
    expect(c.motif).toBe('signal');
    expect(c.material).toBe('glass');
  });
});

describe('resolving a theme', () => {
  it('derives what the theme did not set, and leaves alone what it did', () => {
    const base: ThemeAppearance = { schema: THEME_SCHEMA, kind: 'dark', motif: 'none', values: { 'accent.base': '#3a6cff' } };
    const derivedInk = resolveTheme(base).values['accent.ink'];
    const moved = resolveTheme(withValues(base, { 'accent.base': '#ffd24a' }));
    expect(moved.values['accent.ink']).not.toBe(derivedInk);
    expect(moved.values['accent.fill']).not.toBe(resolveTheme(base).values['accent.fill']);
    // an ink set by hand stays through an accent change
    const pinned = withValues(base, { 'accent.ink': '#101010' });
    expect(resolveTheme(withValues(pinned, { 'accent.base': '#ffd24a' })).values['accent.ink']).toBe('#101010');
    expect([...resolveTheme(pinned).explicit].sort()).toEqual(['accent.base', 'accent.ink']);
  });

  it('gives every token a value of its own kind for the emptiest theme, dark and light', () => {
    for (const kind of ['dark', 'light'] as const) {
      const { values } = resolveTheme({ schema: THEME_SCHEMA, kind, motif: 'none', values: {} });
      for (const t of TOKENS) {
        const v = values[t.key];
        if (t.type === 'color') expect(parseColor(v), t.key).not.toBeNull();
        else if (t.type === 'number') expect(Number(v) >= t.min! && Number(v) <= t.max!, t.key).toBe(true);
        else expect(t.choices, t.key).toContain(v);
      }
      expect(themeFindings({ schema: THEME_SCHEMA, kind, motif: 'none', values: {} }).filter((f) => !f.pass && f.need >= 4.5).map((f) => f.label), kind).toEqual([]);
    }
  });
});

describe('compiling a theme', () => {
  it('writes only plain values: no url, no statement end, no expression a theme could smuggle in', () => {
    for (const b of BUILTIN_THEMES) {
      const c = compileTheme({ ...b.appearance, gradient: { angle: 140, strength: 60, stops: [{ color: '#112233', at: 0 }, { color: '#445566cc', at: 100 }] } });
      for (const [name, value] of Object.entries(c.vars)) {
        expect(name.startsWith('--th-'), name).toBe(true);
        expect(/url\(|[;{}<>\\]|expression|@import|javascript:/i.test(value), `${name}: ${value}`).toBe(false);
      }
      expect(c.vars['--th-stage-image']).toMatch(/^linear-gradient\(140deg, /);
    }
  });

  it('gives every colour an "r g b" twin, and every token a property', () => {
    const c = compileTheme(signal);
    for (const t of TOKENS) {
      if (t.type === 'choice') continue;
      expect(c.vars[cssName(t.key)], t.key).toBeTruthy();
      if (t.type === 'color') expect(c.vars[`${cssName(t.key)}-rgb`], t.key).toMatch(/^\d{1,3} \d{1,3} \d{1,3}$/);
    }
    expect(cssName('surface.raisedHi')).toBe('--th-surface-raised-hi');
  });

  it('makes every material opaque when transparency is reduced, without changing the theme', () => {
    const glass = compileTheme(signal);
    const opaque = compileTheme(signal, { reduceTransparency: true });
    expect(glass.vars['--th-surface-raised']).toMatch(/^rgb\(255 255 255 \/ /);
    expect(opaque.vars['--th-panel-a']).toBe('1');
    expect(opaque.vars['--th-overlay-a']).toBe('1');
    expect(opaque.vars['--th-blur']).toBe('0px');
    expect(opaque.vars['--th-surface-raised']).toMatch(/^#[0-9a-f]{6}$/);
    expect(opaque.material).toBe('solid');
    expect(opaque.resolved.values).toEqual(glass.resolved.values);
  });

  it('hands the terminal, the editor and the shell colours they can use as they are', () => {
    for (const b of BUILTIN_THEMES) {
      const c = compileTheme(b.appearance);
      expect(c.terminal.ansi).toHaveLength(16);
      for (const hex of [c.terminal.background, c.terminal.foreground, c.terminal.cursor, ...c.terminal.ansi, c.editor.background, c.editor.foreground, c.native.background, c.native.titleBar, c.native.symbol]) expect(hex, b.id).toMatch(/^#[0-9a-f]{6}$/);
      expect(c.editor.dark).toBe(b.appearance.kind === 'dark');
      expect(contrast(parseColor(c.native.symbol)!, parseColor(c.native.titleBar)!), b.id).toBeGreaterThan(4.5);
    }
  });
});

describe('readability', () => {
  it('finds unreadable text on the surface it is really on, and offers a colour that passes', () => {
    const grey = withValues(paper, { 'text.muted': '#c9c6cf' });
    const f = themeFindings(grey).find((x) => x.id === 'text.muted on surface.panel')!;
    expect(f.pass).toBe(false);
    expect(f.ratio).toBeLessThan(2);
    const fixed = parseColor(f.repair)!;
    expect(contrast(fixed, over(parseColor(grey.values['surface.panel'] as string)!, parseColor('#000000')!))).toBeGreaterThanOrEqual(4.5);
    // the repair is offered, never applied: the theme is unchanged
    expect(grey.values['text.muted']).toBe('#c9c6cf');
  });

  it('checks see-through text and panels after flattening them, and says when glass makes the check approximate', () => {
    // 40% white on a dark panel is far dimmer than white: the two uncomposited values would pass
    const veiled = themeFindings(withValues(signal, { 'accent.link': '#ffffff' })).find((x) => x.id === 'accent.link on surface.panel')!;
    expect(veiled.pass).toBe(true);
    expect(veiled.approximate).toBe(true);
    expect(themeFindings(paper).find((x) => x.id === 'text.primary on surface.panel')!.approximate).toBe(false);
    expect(themeFindings(signal).find((x) => x.id === 'accent.ink on accent.fill')!.approximate).toBe(false);
  });

  it('says when no colour can pass', () => {
    const mid = parseColor('#777777')!;
    expect(repairContrast(mid, mid, 4.5)).not.toBeNull();
    expect(repairContrast(mid, mid, 9)).toBeNull();
    expect(toHex(repairContrast(parseColor('#ffffff')!, parseColor('#000000')!, 4.5)!)).toBe('#ffffff');
  });
});

describe('checking untrusted theme data', () => {
  const bad = (change: (t: Record<string, unknown>) => void) => {
    const t = JSON.parse(JSON.stringify(signal)) as Record<string, unknown>;
    change(t);
    const checked = checkAppearance(t);
    return checked.ok ? [] : checked.errors;
  };
  it('refuses what is not a theme value, by name', () => {
    expect(bad((t) => { (t.values as Record<string, unknown>)['accent.base'] = 'url(https://x.example/a.png)'; })[0]).toMatch(/Accent: a colour/);
    expect(bad((t) => { (t.values as Record<string, unknown>)['accent.base'] = 'var(--x)'; })).toHaveLength(1);
    expect(bad((t) => { (t.values as Record<string, unknown>)['accent.base'] = 'red'; })).toHaveLength(1);
    expect(bad((t) => { (t.values as Record<string, unknown>)['text.primary'] = '#ffffff80'; })[0]).toMatch(/cannot be see-through/);
    expect(bad((t) => { (t.values as Record<string, unknown>)['shape.panel'] = 400; })[0]).toMatch(/between 0 and 24/);
    expect(bad((t) => { (t.values as Record<string, unknown>)['material.blur'] = Number.POSITIVE_INFINITY; })).toHaveLength(1);
    expect(bad((t) => { (t.values as Record<string, unknown>)['type.ui'] = 'Comic Sans, url(x)'; })).toHaveLength(1);
    expect(bad((t) => { (t.values as Record<string, unknown>)['selector .x'] = '#ffffff'; })[0]).toMatch(/not something a theme can set/);
    expect(bad((t) => { t.css = 'body{display:none}'; })[0]).toMatch(/"css" is not part of a theme/);
    expect(bad((t) => { t.kind = 'sepia'; })).toHaveLength(1);
    expect(bad((t) => { t.motif = 'fireworks'; })).toHaveLength(1);
  });

  it('refuses prototype keys and objects that are not plain', () => {
    const t = JSON.parse(`{"schema":1,"kind":"dark","motif":"none","values":{"__proto__":{"polluted":true},"constructor":"#ffffff"}}`);
    const checked = checkAppearance(t);
    expect(checked.ok).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(checkAppearance([]).ok).toBe(false);
    expect(checkAppearance(null).ok).toBe(false);
  });

  it('refuses a theme from a newer format whole, with the reason, and never a trimmed copy of it', () => {
    const errors = bad((t) => { t.schema = THEME_SCHEMA + 1; (t.values as Record<string, unknown>)['future.token'] = '#fff'; });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/newer Lattice Aspect/);
  });

  it('bounds the gradient: two to four typed stops', () => {
    const stop = (at: number) => ({ color: '#102030', at });
    expect(bad((t) => { t.gradient = { angle: 90, strength: 50, stops: [stop(0), stop(25), stop(50), stop(75), stop(100)] }; })[0]).toMatch(/two to 4/);
    expect(bad((t) => { t.gradient = { angle: 90, strength: 50, stops: [stop(0), { color: 'linear-gradient(red, blue)', at: 100 }] }; })).toHaveLength(1);
    expect(bad((t) => { t.gradient = { angle: 900, strength: 50, stops: [stop(0), stop(100)] }; })).toHaveLength(1);
    expect(bad((t) => { t.gradient = { angle: 90, strength: 50, stops: [stop(100), stop(0)], image: 'x' }; })).toHaveLength(1);
    const ok = checkAppearance({ ...signal, gradient: { angle: 90, strength: 50, stops: [stop(100), stop(0)] } });
    expect(ok.ok && ok.value.gradient!.stops.map((s) => s.at)).toEqual([0, 100]);
  });
});

describe('which theme a document shows', () => {
  const a: ThemeAssignments = {
    rev: 3,
    app: { mode: 'fixed', ref: ref('ember') },
    workspaces: { 'ws-a': { mode: 'fixed', ref: ref('constellation') } },
    clients: { 'door:rd0123456789abcdef': { mode: 'system', dark: ref('contrast'), light: ref('paper') } },
  };
  it('takes the client’s own choice, then the workspace’s, then the default, then Signal', () => {
    expect(resolveBinding(null, { prefersDark: true })).toMatchObject({ ref: ref('signal'), source: 'builtin', masked: [] });
    expect(resolveBinding(a, { profile: 'desktop', workspaceId: 'ws-b', prefersDark: true })).toMatchObject({ ref: ref('ember'), source: 'app', masked: [] });
    expect(resolveBinding(a, { profile: 'desktop', workspaceId: 'ws-a', prefersDark: true })).toMatchObject({ ref: ref('constellation'), source: 'workspace', masked: ['app'] });
    expect(resolveBinding(a, { profile: 'door:rd0123456789abcdef', workspaceId: 'ws-a', prefersDark: true })).toMatchObject({ ref: ref('contrast'), source: 'client', masked: ['workspace', 'app'], followsSystem: true });
  });
  it('follows the system with the dark and light themes that binding chose', () => {
    expect(resolveBinding(a, { profile: 'door:rd0123456789abcdef', prefersDark: false }).ref).toEqual(ref('paper'));
    // a theme being light is not a preference: a fixed light theme stays under a dark system
    expect(resolveBinding({ rev: 1, app: { mode: 'fixed', ref: ref('paper') }, workspaces: {}, clients: {} }, { prefersDark: true }).ref).toEqual(ref('paper'));
  });
  it('lists every place a theme is used', () => {
    expect(usesOf(a, 'paper')).toEqual([{ scope: 'client', profile: 'door:rd0123456789abcdef' }]);
    expect(usesOf(a, 'ember', ref('ember').revision)).toEqual([{ scope: 'app' }]);
    expect(usesOf(a, 'ember', 'b-0000')).toEqual([]);
    expect(usesOf(a, 'signal')).toEqual([]);
  });
  it('offers the built-ins as library records holding the revision they are addressed by', () => {
    const records = builtinRecords();
    expect(records.map((r) => r.id)).toEqual(['signal', 'constellation', 'ember', 'paper', 'contrast']);
    for (const r of records) expect(r.revisions[r.current]!.appearance).toEqual(builtinTheme(r.id)!.appearance);
  });
});

describe('the theme file', () => {
  it('round-trips a theme to the same bytes, whatever the reader’s own settings', () => {
    const custom = withValues({ ...signal, gradient: { angle: 30, strength: 40, stops: [{ color: '#201040', at: 0 }, { color: '#000000', at: 100 }] } }, { 'shape.panel': 20, 'type.heading': 'inter' });
    const text = exportThemeFile({ name: 'Robin’s violet', description: 'Rounder', author: 'Robin' }, custom);
    const parsed = parseThemeFile(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.theme).toEqual(custom);
    expect(exportThemeFile(parsed.value, parsed.value.theme)).toBe(text);
    // the file is the authored theme: nothing a device adds (reduced transparency) is in it
    expect(text).not.toMatch(/reduce|workspace|profile|door:|[A-Za-z]:\\\\/);
    expect(Object.keys(JSON.parse(text))).toEqual(['format', 'version', 'name', 'description', 'author', 'theme']);
  });

  it('refuses what is not a theme file before making anything from it', () => {
    const good = exportThemeFile({ name: 'A' }, signal);
    const edit = (change: (f: Record<string, unknown>) => void) => { const f = JSON.parse(good); change(f); return parseThemeFile(JSON.stringify(f)); };
    expect(parseThemeFile('').ok).toBe(false);
    expect(parseThemeFile('{not json').ok).toBe(false);
    expect(parseThemeFile('{"format":"something-else"}').ok).toBe(false);
    expect(parseThemeFile(' '.repeat(THEME_FILE_MAX_BYTES + 1)).ok).toBe(false);
    expect(edit((f) => { f.version = THEME_SCHEMA + 1; })).toMatchObject({ ok: false, errors: [expect.stringMatching(/newer Lattice Aspect/)] });
    expect(edit((f) => { f.name = '   '; }).ok).toBe(false);
    expect(edit((f) => { f.script = 'alert(1)'; }).ok).toBe(false);
    expect(edit((f) => { f.assignments = { app: 'x' }; }).ok).toBe(false);
    expect(edit((f) => { (f.theme as Record<string, unknown>).fontUrl = 'https://fonts.example/x.woff2'; }).ok).toBe(false);
    const named = edit((f) => { f.name = `  Line\u0000break\n${'x'.repeat(200)}`; });
    expect(named.ok && named.value.name.length).toBe(80);
    expect(named.ok && [...named.value.name].some((ch) => ch.charCodeAt(0) < 32)).toBe(false);
  });
});
