import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { MAKE_PICTURE_HINT, STUDIO_PARAMS, StartHere } from '../StartHere';
import { panelType } from '../../panels/registry';
import { setModules } from '../../modules';
import type { ModuleId } from '@shared/modules';

/**
 * The first screen's layout (2026-11-23, list 3 real use, F7): at 1920 × 1080 the four cards shrank under their content and
 * spilled over the "Run a model on this PC" row beneath them. The grid grows to fill the height and never shrinks under its
 * cards; the screen (.sh, overflow auto) scrolls instead.
 */
const css = fs.readFileSync(path.resolve(__dirname, '../../styles/start-here.css'), 'utf8');
const rule = (selector: string) => new RegExp(`(^|\\n)${selector.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`).exec(css)?.[2] ?? '';

describe('the first screen\'s layout', () => {
  it('keeps the same type scale on ultrawide screens and lets projects and notes take different heights', () => {
    expect(rule('.sh-head h1')).toMatch(/clamp\([^)]*, 36px\)/);
    expect(rule('.sh-card-head h2')).toMatch(/clamp\([^)]*, 20px\)/);
    const desktop = css.slice(css.indexOf('@media (min-width: 1500px)'));
    expect(desktop).toContain('grid-template-rows: auto auto;');
    expect(desktop).not.toMatch(/\.sh-(?:head h1|card-head h2|says)\s*\{[^}]*\bfont(?:-size)?\s*:/);
  });

  it('the four cards never shrink under their content, so nothing under them is overlapped; the screen scrolls', () => {
    expect(rule('.sh-grid')).toMatch(/flex: 1 0 auto;/);
    expect(rule('.sh > .su-git-card')).toMatch(/flex: none;/);
    expect(rule('.sh')).toMatch(/overflow: auto;/);
    expect(rule('.sh-extra')).toMatch(/flex: none;/);
  });
});

/**
 * A newcomer's one press into Image and video (2026-11-23, a real run on a fresh install: the only way there was Local models
 * and then the navigation). The row sits beside "Run a model on this PC", in the same shape, and opens the Image and video
 * panel on Creative Studio, which shows its find-or-install card while no ComfyUI is known (creative-studio.test.ts and
 * media-find.test.ts hold that card).
 */
describe('Start here: Make a picture or a video', () => {
  afterEach(() => setModules(undefined));
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const draw = () => renderToStaticMarkup(createElement(StartHere, { onOpenSetup: () => undefined }));
  const off = (...ids: ModuleId[]) => setModules(ids.map((id) => ({ id, label: id, on: false, wired: true })));

  it('a row beside Run a model on this PC, in the same shape, while Image and video is on', () => {
    const html = draw();
    const rows = html.slice(html.indexOf('aria-label="On this PC"'));
    expect(rows.match(/<button class="sh-row"/g)).toHaveLength(2);
    expect(text(rows)).toMatch(/Run a model on this PC .* Make a picture or a video Describe what you want, pick a model and create it in Creative Studio\. It uses ComfyUI\. If that isn’t on this PC yet, it finds it or offers to install it\. Nothing happens until you click its button\./);
    expect(rows).toContain(`title="${MAKE_PICTURE_HINT}"`);
    off('local-media');
    expect(draw()).not.toContain('Make a picture or a video');
    expect(draw()).toContain('Run a model on this PC');
    off('local-models');
    expect(draw()).toContain('Make a picture or a video');
    expect(draw()).not.toContain('Run a model on this PC');
    off('local-models', 'local-media');
    expect(draw()).not.toContain('class="sh-extra"');
  });

  it('opens Image and video on Creative Studio: the parameters the panel reads as that mode', () => {
    expect(panelType('local-media')!.parse(STUDIO_PARAMS)).toEqual({ mediaMode: 'studio' });
  });

  it('the two rows stand side by side where each has room, stacked otherwise, and never shrink under the cards', () => {
    expect(rule('.sh-extra')).toMatch(/flex: none;/);
    expect(rule('.sh-extra')).toMatch(/grid-template-columns: repeat\(auto-fit, minmax\(min\(100%, 420px\), 1fr\)\);/);
  });
});
