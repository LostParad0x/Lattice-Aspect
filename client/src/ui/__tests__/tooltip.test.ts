import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { placeTip, restoreTitle, skips, STASH, stashTitle, tipSource, titleIsName, type TipNode } from '../tooltip';

/**
 * Styled tooltips (2026-11-30, UI package 2; ui/tooltip.ts): every title becomes a tooltip without touching a call site.
 * The pure parts are drawn here without a browser: which element and words are chosen, the stash and its exact restore
 * (the app's own change wins), the accessible name kept while stashed, the placement arithmetic and the opt-outs.
 */

/** A small element: attributes, classes, a parent and its words, as much as the helpers read. */
class El implements TipNode {
  attrs = new Map<string, string>();
  parentElement: El | null = null;
  classes: Set<string>;
  labels?: ArrayLike<unknown> | null;
  constructor(public tagName: string, init: Record<string, string> = {}, classes: string[] = [], public textContent: string | null = '', public namespaceURI: string | null = 'http://www.w3.org/1999/xhtml') {
    for (const [k, v] of Object.entries(init)) this.attrs.set(k, v);
    this.classes = new Set(classes);
  }
  classList = { contains: (c: string) => this.classes.has(c) };
  getAttribute(n: string) {
    return this.attrs.has(n) ? this.attrs.get(n)! : null;
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v);
  }
  removeAttribute(n: string) {
    this.attrs.delete(n);
  }
  hasAttribute(n: string) {
    return this.attrs.has(n);
  }
  in(parent: El): this {
    this.parentElement = parent;
    return this;
  }
}
const html = () => new El('HTML');
const SVG = 'http://www.w3.org/2000/svg';

describe('which element and which words', () => {
  it('takes the element’s own title, else the nearest ancestor’s, keeping line breaks', () => {
    const root = html();
    const btn = new El('BUTTON', { title: 'Collapse the navigation\n(Ctrl+B)' }).in(root);
    const icon = new El('svg', {}, [], '', SVG).in(btn);
    const path = new El('path', {}, [], '', SVG).in(icon);
    expect(tipSource(btn)).toEqual({ el: btn, text: 'Collapse the navigation\n(Ctrl+B)' });
    expect(tipSource(path)?.el).toBe(btn);
    expect(tipSource(path)?.text).toContain('\n');
  });
  it('passes over an empty or blank title and SVG elements, whose titles are <title> children', () => {
    const root = html();
    const row = new El('DIV', { title: 'The row' }).in(root);
    const blank = new El('SPAN', { title: '   ' }).in(row);
    expect(tipSource(blank)?.el).toBe(row);
    const svg = new El('svg', { title: 'not a tip' }, [], '', SVG).in(root);
    expect(tipSource(svg)).toBeNull();
    expect(tipSource(null)).toBeNull();
  });
  it('still finds the element shown now, whose title is stashed', () => {
    const btn = new El('BUTTON', { [STASH]: 'Settings' }).in(html());
    expect(tipSource(btn)).toEqual({ el: btn, text: 'Settings' });
  });
  it('leaves alone data-ui-tip="off" on the element or any ancestor, the terminal, the editor, the Browser view and frames', () => {
    const root = html();
    const off = new El('DIV', { 'data-ui-tip': 'off' }).in(root);
    expect(tipSource(new El('BUTTON', { title: 'x' }).in(off))).toBeNull();
    expect(tipSource(new El('BUTTON', { title: 'x', 'data-ui-tip': 'off' }).in(root))).toBeNull();
    for (const cls of ['xterm', 'cm-editor', 'br-host']) {
      const area = new El('DIV', {}, [cls]).in(root);
      const inner = new El('SPAN', { title: 'from the other program' }).in(new El('DIV').in(area));
      expect(tipSource(inner), cls).toBeNull();
    }
    expect(tipSource(new El('IFRAME', { title: 'A page' }).in(root))).toBeNull();
    expect(skips(new El('webview'))).toBe(true);
    // an opt-out above a titled ancestor still wins
    const outer = new El('SECTION', { 'data-ui-tip': 'off' }).in(root);
    const titled = new El('DIV', { title: 'Card' }).in(outer);
    expect(tipSource(new El('SPAN').in(titled))).toBeNull();
  });
});

describe('stash and restore', () => {
  it('moves the title aside while shown and puts it back exactly', () => {
    const btn = new El('BUTTON', { title: 'Open another', class: 'ide-place' }, [], 'Agents').in(html());
    stashTitle(btn, 'ui-tip-1');
    expect(btn.hasAttribute('title')).toBe(false);
    expect(btn.getAttribute(STASH)).toBe('Open another');
    restoreTitle(btn, 'ui-tip-1');
    expect(btn.getAttribute('title')).toBe('Open another');
    expect([...btn.attrs.keys()].sort()).toEqual(['class', 'title']);
  });
  it('keeps the app’s value when the app changes the title while it is stashed, and drops the stash', () => {
    const btn = new El('BUTTON', { title: 'Show the navigation' }).in(html());
    stashTitle(btn, 'ui-tip-1');
    btn.setAttribute('title', 'Collapse the navigation');
    restoreTitle(btn, 'ui-tip-1');
    expect(btn.getAttribute('title')).toBe('Collapse the navigation');
    expect(btn.hasAttribute(STASH)).toBe(false);
  });
  it('keeps the name when the title was the only one (aria-label for the time), never over an existing aria-label', () => {
    const icon = new El('BUTTON', { title: 'Settings' }, [], '').in(html());
    expect(titleIsName(icon)).toBe(true);
    stashTitle(icon, 'ui-tip-1');
    expect(icon.getAttribute('aria-label')).toBe('Settings');
    expect(icon.hasAttribute('aria-describedby')).toBe(false);
    restoreTitle(icon, 'ui-tip-1');
    expect(icon.hasAttribute('aria-label')).toBe(false);
    expect(icon.getAttribute('title')).toBe('Settings');

    const named = new El('BUTTON', { title: 'Collapse the navigation (Ctrl+B)', 'aria-label': 'Collapse the navigation' }, [], '').in(html());
    expect(titleIsName(named)).toBe(false);
    stashTitle(named, 'ui-tip-2');
    expect(named.getAttribute('aria-label')).toBe('Collapse the navigation');
    expect(named.getAttribute('aria-describedby')).toBe('ui-tip-2');
    restoreTitle(named, 'ui-tip-2');
    expect(named.getAttribute('aria-label')).toBe('Collapse the navigation');
    expect(named.hasAttribute('aria-describedby')).toBe(false);
  });
  it('adds no description when the title only repeats the aria-label', () => {
    const btn = new El('BUTTON', { title: 'Back', 'aria-label': 'Back' }, [], '').in(html());
    stashTitle(btn, 'ui-tip-1');
    expect(btn.hasAttribute('aria-describedby')).toBe(false);
    restoreTitle(btn, 'ui-tip-1');
    expect([...btn.attrs.entries()]).toEqual([['aria-label', 'Back'], ['title', 'Back']]);
  });
  it('keeps the description when the element has words of its own: describedby the tooltip, added to what was there', () => {
    const btn = new El('BUTTON', { title: 'Ctrl-click: open another', 'aria-describedby': 'hint-3' }, [], 'Agents').in(html());
    stashTitle(btn, 'ui-tip-1');
    expect(btn.getAttribute('aria-describedby')).toBe('hint-3 ui-tip-1');
    expect(btn.hasAttribute('aria-label')).toBe(false);
    restoreTitle(btn, 'ui-tip-1');
    expect(btn.getAttribute('aria-describedby')).toBe('hint-3');
  });
  it('leaves an aria-label or aria-describedby the app changed meanwhile as the app set it, less the tooltip’s id', () => {
    const icon = new El('BUTTON', { title: 'Mute' }, [], '').in(html());
    stashTitle(icon, 'ui-tip-1');
    icon.setAttribute('aria-label', 'Unmute');
    restoreTitle(icon, 'ui-tip-1');
    expect(icon.getAttribute('aria-label')).toBe('Unmute');

    const btn = new El('BUTTON', { title: 'x' }, [], 'Row').in(html());
    stashTitle(btn, 'ui-tip-1');
    btn.setAttribute('aria-describedby', 'ui-tip-1 err-2');
    restoreTitle(btn, 'ui-tip-1');
    expect(btn.getAttribute('aria-describedby')).toBe('err-2');
  });
  it('treats a labelled field, an image with alt words and a placeholder as named already', () => {
    const input = new El('INPUT', { title: 'Search sessions by title, folder or output' }, [], '');
    input.labels = [{}];
    expect(titleIsName(input)).toBe(false);
    expect(titleIsName(new El('INPUT', { title: 't', placeholder: 'Find a session' }, [], ''))).toBe(false);
    expect(titleIsName(new El('IMG', { title: 't', alt: 'A preview' }, [], ''))).toBe(false);
    expect(titleIsName(new El('IMG', { title: 't', alt: '' }, [], ''))).toBe(true);
    expect(titleIsName(new El('SPAN', { title: 't', 'aria-labelledby': 'a' }, [], ''))).toBe(false);
  });
});

describe('placement', () => {
  const view = { width: 1920, height: 1040 };
  it('sits above its element, centred on it, with a small gap', () => {
    const at = placeTip({ left: 100, top: 200, width: 40, height: 28 }, { width: 120, height: 24 }, view);
    expect(at).toEqual({ left: 60, top: 170, side: 'above' });
  });
  it('goes below when there is no room above', () => {
    const at = placeTip({ left: 100, top: 10, width: 40, height: 28 }, { width: 120, height: 24 }, view);
    expect(at.side).toBe('below');
    expect(at.top).toBe(44);
  });
  it('stays inside the window by the margin at either edge', () => {
    expect(placeTip({ left: 0, top: 300, width: 20, height: 20 }, { width: 200, height: 24 }, view).left).toBe(8);
    expect(placeTip({ left: 1910, top: 300, width: 10, height: 20 }, { width: 200, height: 24 }, view).left).toBe(1920 - 8 - 200);
  });
  it('takes the roomier side and clamps when a tall tip fits neither', () => {
    const at = placeTip({ left: 500, top: 700, width: 40, height: 20 }, { width: 300, height: 900 }, view);
    expect(at.side).toBe('above');
    expect(at.top).toBe(8);
  });
});

describe('where the host is mounted', () => {
  const src = path.resolve(__dirname, '..', '..');
  const read = (rel: string) => fs.readFileSync(path.join(src, rel), 'utf8');
  it('one per document: the shell for the main window, workspace windows and panel windows for their own', () => {
    expect(read('workspaces/Shell.tsx')).toContain('<TooltipHost />');
    expect(read('workspaces/ownWindows.ts')).toMatch(/attachTooltips\(doc\)/);
    expect(read('workspaces/DockHost.tsx')).toMatch(/attachTooltips\(w\.document\)/);
  });
  it('not on the touch page', () => {
    expect(read('touch/main.tsx')).not.toMatch(/TooltipHost|attachTooltips/);
  });
});
