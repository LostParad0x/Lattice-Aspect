import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The refinement layer (2026-11-30, UI package 1; styles/ide-refine.css, adapted from Beautiful UI, MIT): one standard per
 * kind of control, laid over the earlier layers. It must take every colour, face and corner from the theme (so the five
 * shipped themes and Theme Studio's drafts draw it), never force a rule with !important, load directly after the depth
 * pass in every entry that loads the depth pass, and stop its motion the way the app's other sheets do.
 */
const src = path.resolve(__dirname, '..');
const raw = fs.readFileSync(path.join(src, 'styles', 'ide-refine.css'), 'utf8');
const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');

describe('ide-refine.css', () => {
  it('holds no colour literal: no hex, rgb(), hsl() or oklch() with numbers, and no named colour but transparent and the forced-colours keyword', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(\s*\d/i);
    expect(css).not.toMatch(/\bhsla?\(\s*\d/i);
    expect(css).not.toMatch(/\b(?:oklch|oklab|lab|lch|hwb)\(\s*\d/i);
    expect(css).not.toMatch(/:\s*(?:white|black)\b|[\s,(](?:white|black)\s*[),\d]/i);
  });
  it('names no font family, sets no literal size on the type scale and no literal corner', () => {
    for (const m of css.matchAll(/font-family\s*:\s*([^;]+);/g)) expect(m[1]!.trim()).toMatch(/^var\(--font-[a-z]+\)$/);
    expect(css).not.toMatch(/font\s*:/);
    expect(css).not.toMatch(/font-size\s*:\s*\d/);
    expect(css).not.toMatch(/border-radius\s*:\s*\d+(?:\.\d+)?px/);
  });
  it('never uses !important', () => {
    expect(css).not.toMatch(/!\s*important/i);
  });
  it('defines the house motion values on the bridge root and points the depth pass’s easing at them', () => {
    expect(css).toContain('--ui-ease: cubic-bezier(0.23, 1, 0.32, 1);');
    for (const v of ['--ui-hover: 120ms;', '--ui-press: 150ms;', '--ui-toggle: 200ms;', '--ui-expand: 300ms;', '--dp-ease: var(--ui-ease);']) expect(css).toContain(v);
    expect(css).toMatch(/html\[data-shell='spatial'\]\[data-frame\]\[data-identity\] \.th-scope \{\s*--ui-ease/);
  });
  it('covers each kind of control', () => {
    for (const s of ['.btn', '.set-switch', '.call-switch', '.seg', '.ag-spinner', '.fr-usage-bar', '.sw-panel-loading', '.dp-empty', '.sw-menu', '.ui-ring', '.ui-skeleton', '.ui-shimmer', '.cmp-state', '.ag-dot']) expect(css).toContain(s);
  });
  it('leaves the parts with their own job alone: the conversation, the issue colours, the touch view and the pinned health dot', () => {
    expect(css).not.toMatch(/\.tp-[a-z]/);
    expect(css).not.toMatch(/\.ic-[a-z]/);
    expect(css).not.toMatch(/\.tv-[a-z]/);
    expect(css).not.toMatch(/\.hl-dot/);
  });
  it('keeps the theme’s empty-state mark and display titles: no rule for the mark, none for the EmptyState, .empty or .cv-empty title', () => {
    expect(css).not.toContain('.dp-empty-mark');
    const title = /([^{}]*)> :is\(b, strong, h2, h3, h4\):first-of-type \{/.exec(css)?.[1] ?? '';
    expect(title).toContain('.rm-empty');
    for (const s of ['.dp-empty', '.empty,', '.cv-empty']) expect(title).not.toContain(s);
  });
  it('pulses Creative Studio’s busy dot only under rich motion, as before', () => {
    const fx = css.slice(css.indexOf("[data-fx] {"), css.indexOf('.ui-ring {'));
    expect(fx).toMatch(/\.t-busy > \.cs-dot \{\s*animation: ui-pulse/);
    expect(css.slice(0, css.indexOf("[data-fx] {"))).toMatch(/\.t-busy > \.cs-dot \{\s*animation: none;/);
  });
  it('stops its motion with Settings’ Motion off and with the system’s reduce unless Motion is on', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toContain(":not([data-motion='on'])");
    expect(css).toContain("[data-motion='off']");
    for (const name of ['.ag-spinner', '.sw-menu', '.set-switch::before', '.sw-panel-loading', '.ui-skeleton', '.ui-shimmer', '.ui-ring-arc', 'transform: none']) expect(reduced).toContain(name);
    // the entrance runs only where the app allows rich motion
    expect(css).toMatch(/\[data-fx\] \{\s*:is\(\.sw-menu, \.modal, \.toast\)/);
  });
  it('loads directly after ide-depth.css in every entry that loads ide-depth.css', () => {
    const entries: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && fs.readFileSync(p, 'utf8').includes("styles/ide-depth.css';")) entries.push(p);
      }
    };
    walk(src);
    expect(entries.some((f) => f.endsWith('main.tsx'))).toBe(true);
    for (const f of entries) {
      const text = fs.readFileSync(f, 'utf8');
      expect(text, path.relative(src, f)).toMatch(/styles\/ide-depth\.css';\r?\nimport '[./]*\/?styles\/ide-refine\.css';/);
    }
  });
  it('leaves the input inside a wrapper field bare, and lets the wrapper show the focus (no field inside a field)', () => {
    const wrappers = '.sw-search-field, .sw-lib-search, .ts-search, .vc-search, .cv-search, .team-mgr-search, .br-address';
    const rows = '.sw-palette-input, .tk-add';
    const bare = new RegExp(`:is\\(${(wrappers + ', ' + rows).replace(/[.()]/g, '\\$&')}\\) :is\\(input, textarea, \\.input\\)[^{]*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
    for (const d of ['min-height: 0;', 'border: 0;', 'border-radius: 0;', 'outline: none;', 'background: transparent;', 'box-shadow: none;']) expect(bare).toContain(d);
    // the bare rule also covers hover and focus, which the field rules otherwise outweigh
    expect(css).toContain(`:is(${wrappers}, ${rows}) :is(input, textarea, .input):is(:hover, :focus, :focus-visible)`);
    expect(css).toMatch(new RegExp(`:is\\(${wrappers.replace(/[.()]/g, '\\$&')}\\):focus-within \\{\\s*border-color: var\\(--line-3\\);\\s*box-shadow: 0 0 0 3px rgb\\(var\\(--id-rgb\\) / 0\\.22\\)`));
    // a wrapper whose input is itself the field, and the composers, are left alone
    for (const s of ['.set-search', '.is-title-field', 'composer']) expect(css).not.toContain(s);
  });
});
