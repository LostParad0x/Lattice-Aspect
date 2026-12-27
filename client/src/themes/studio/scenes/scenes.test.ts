import fs from 'node:fs';
import path from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_THEMES, compileTheme } from '@shared/themes';
import { newDraft } from '../draft';
import { Preview } from '../Preview';
import { SCENES } from './index';

/**
 * Theme Studio's preview scenes (docs/THEMES.md; the contract is ./types.ts): each renders from sample data for every
 * built-in theme at both widths, stays inert (no store, service, dock, timer, effect or handler), lays out without a
 * colour of its own, and the code scene carries the compiled editor and terminal colours so an edit to them shows.
 * A .ts file, not .tsx: vitest.config.ts collects client tests as *.test.ts; each scene's render() returns the element.
 */

const here = __dirname;
const render = (id: string, theme = BUILTIN_THEMES[0]!, narrow = false) => {
  const scene = SCENES.find((s) => s.id === id)!;
  return renderToStaticMarkup(scene.render({ compiled: compileTheme(theme.appearance), narrow }) as ReactElement);
};

describe('the preview scenes', () => {
  it('are the six the studio lists, in order', () => {
    expect(SCENES.map((s) => s.id)).toEqual(['chrome', 'home', 'issues', 'conversation', 'controls', 'code']);
    for (const s of SCENES) {
      expect(s.label.length).toBeGreaterThan(2);
      expect(s.about.length).toBeGreaterThan(10);
    }
  });

  it('render for every built-in theme at both widths, each marked as sample data', () => {
    for (const theme of BUILTIN_THEMES) {
      for (const narrow of [false, true]) {
        for (const s of SCENES) {
          const html = render(s.id, theme, narrow);
          expect(html, `${s.id} · ${theme.id} · narrow ${narrow}`).toContain('Sample data');
          expect(html).toContain(`ths-scene ths-${s.id}`);
          expect(html).toContain(`aria-label="${s.label.replace(/&/g, '&amp;')} (sample data)"`);
          if (narrow) expect(html).toContain('ths-narrow');
        }
      }
    }
  });

  it('keeps the scroll region accessible while every control inside the sample remains inert', () => {
    const draft = newDraft({ name: 'Test', description: '', builtin: false, appearance: BUILTIN_THEMES[0]!.appearance });
    const html = renderToStaticMarkup(createElement(Preview, { draft, reduced: false }));
    const stage = html.match(/<div class="ts-stage [^>]*>/)?.[0] ?? '';
    expect(stage).toContain('role="region"');
    expect(stage).toContain('aria-label="Sample preview"');
    expect(stage).toMatch(/tabindex="0"/i);
    expect(stage).not.toMatch(/\sinert\b/);
    expect(html).toMatch(/<div class="ts-stage-inner" inert="">.*Search \(sample\)/s);
  });

  it('shows hover samples without directing people to point at inert controls', () => {
    const html = render('controls');
    expect(html).not.toContain('point at it');
    expect(html.match(/class="ths-ctl-cell ths-ctl-hover"/g)).toHaveLength((html.match(/class="ths-ctl-row"/g) ?? []).length);
  });

  it('stay inert: no store, service, dock or server import, and no fetch, timer, effect or handler', () => {
    const files = fs.readdirSync(here).filter((f) => /\.(tsx?|css)$/.test(f) && f !== path.basename(__filename));
    expect(files.length).toBeGreaterThanOrEqual(9);
    const banned = ['fetch(', 'setInterval(', 'setTimeout(', 'useEffect(', 'onClick='];
    for (const f of files) {
      const text = fs.readFileSync(path.join(here, f), 'utf8');
      const imports = [...text.matchAll(/(?:from\s+|import\s+)['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      for (const p of imports) expect(/store|\/api|queries\/|dock|server\//.test(p), `${f} imports ${p}`).toBe(false);
      for (const b of banned) expect(text.includes(b), `${f} contains ${b}`).toBe(false);
    }
  });

  it('scenes.css holds layout only: no colour literal, sizes on the type scale', () => {
    const css = fs.readFileSync(path.join(here, 'scenes.css'), 'utf8');
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/rgba?\(\s*\d/);
    expect(css).not.toMatch(/hsla?\(/);
    expect(css).not.toMatch(/font-size\s*:\s*(9|1[0-7])(\.\d+)?px/);
    // every rule is the scenes' own: each selector in it names a ths- class
    for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g)) {
      // split on the list's own commas, not those inside :is(…)
      for (const sel of m[1]!.split(/,(?![^(]*\))/)) expect(sel.includes('.ths-'), `${sel.trim()} names no ths- class`).toBe(true);
    }
  });

  it('the conversation scene draws a waiting request with the request card\u2019s own face', () => {
    const html = render('conversation');
    expect(html).toContain('class="cmp-card rq dq s-pending"');
    expect(html).toContain('The agent is paused until you answer.');
    expect(html).not.toContain('left.');
    expect(html.match(/type="radio"/g)).toHaveLength(4);
    expect(html).toMatch(/<input type="radio" name="ths-request-q0" checked=""/);
    expect(html).not.toContain('class="managed-request"');
  });

  it('the code scene carries the compiled editor and terminal colours', () => {
    for (const theme of BUILTIN_THEMES) {
      const compiled = compileTheme(theme.appearance);
      const html = render('code', theme).toLowerCase();
      expect(html, theme.id).toContain(compiled.editor.background.toLowerCase());
      const syntax = new Set(Object.values(compiled.editor.syntax).map((c) => c.toLowerCase()).filter((c) => html.includes(c)));
      expect(syntax.size, theme.id).toBeGreaterThanOrEqual(6);
      expect(html).toContain(compiled.terminal.background.toLowerCase());
      for (const c of compiled.terminal.ansi) expect(html, `${theme.id} ansi ${c}`).toContain(c.toLowerCase());
    }
  });
});
