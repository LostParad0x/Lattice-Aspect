import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * One type scale (2026-11-09, the depth pass): the spatial workspace's stylesheets size their text with the five tokens
 * of styles/tokens.css (--fs-0 11px to --fs-4 16px). Seventeen pixel sizes from 9px to 17px had grown across them, a panel at a
 * time, which is how a look drifts. A literal between 9px and 17px in a font-size or font declaration must not come
 * back. Display sizes of 18px and more (the clock, a hero figure) and glyph sizes under 9px are written as they are.
 * The sheets drawn for the previous interface keep the sizes they were drawn with: the interface itself was removed on
 * 2026-11-10, and what is left of them (the 3D map's labels, the menus, the badges) is unchanged.
 */
const root = path.resolve(__dirname, '..');
const PREVIOUS = new Set(['tokens.css', 'command.css', 'command-halo.css', 'dash.css', 'halo.css', 'app.css']);

function sheets(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sheets(p, out);
    else if (e.name.endsWith('.css') && !PREVIOUS.has(e.name)) out.push(p);
  }
  return out;
}

/** The pixel sizes a declaration sets: every one in font-size (calc() included), the first in a font shorthand. */
function literalSizes(css: string): Array<{ line: number; text: string }> {
  const found: Array<{ line: number; text: string }> = [];
  const inScale = (px: number) => px >= 9 && px <= 17;
  for (const m of css.matchAll(/(^|[;{\s])(font-size|font)\s*:\s*([^;{}]+)/g)) {
    const sizes = [...m[3]!.matchAll(/(?<![\w./-])(\d+(?:\.\d+)?)px\b/g)].map((s) => Number(s[1]));
    const set = m[2] === 'font' ? sizes.slice(0, 1) : sizes;
    if (set.some(inScale)) found.push({ line: css.slice(0, m.index).split('\n').length, text: `${m[2]}: ${m[3]!.trim()}` });
  }
  return found;
}

describe('one type scale in the spatial workspace', () => {
  const files = sheets(root);
  it('finds the stylesheets', () => {
    expect(files.length).toBeGreaterThan(20);
    expect(files.some((f) => f.endsWith('ide-depth.css'))).toBe(true);
  });
  for (const file of files) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    it(`${rel} sizes its text with the tokens`, () => {
      const css = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
      expect(literalSizes(css).map((f) => `${rel}:${f.line} ${f.text}`)).toEqual([]);
    });
  }
  it('reads the declarations it is meant to', () => {
    expect(literalSizes('.a { font-size: 12.5px; }\n.b { font: 600 14px/18px sans-serif; }\n.c { font-size: calc(13px * var(--k)); }').map((f) => f.line)).toEqual([1, 2, 3]);
    expect(literalSizes('.a { font-size: var(--fs-2); }\n.b { font: 300 68px/0.92 serif; }\n.c { font: 600 var(--fs-3)/18px sans-serif; }\n.d { font-size: 8.5px; }')).toEqual([]);
  });
});
