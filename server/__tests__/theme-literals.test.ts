import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { literalCount, sheets } from '../../scripts/theme-audit.mjs';

/**
 * A stylesheet takes its colours from the theme (docs/THEMES.md, "Colouring a stylesheet"). This keeps it so: each sheet
 * may hold at most the colour literals it held when the sweep finished (scripts/theme-literals.json: the older token
 * blocks ?frame=off and ?identity=off still show, identity colours, masks, the logo's gold), and a sheet that is not in
 * that list may hold none. The count only goes down: lower a sheet's number when you remove literals from it.
 */
const root = path.resolve(__dirname, '../..');
const allowed = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'theme-literals.json'), 'utf8')) as { sheets: Record<string, number> };
const rel = (file: string) => path.relative(path.join(root, 'client', 'src'), file).replace(/\\/g, '/');

describe('colour literals in the stylesheets', () => {
  it('are no more than each sheet is allowed, and none in a sheet that is not listed', () => {
    const over: string[] = [];
    for (const file of sheets() as string[]) {
      const name = rel(file);
      const have = (literalCount(fs.readFileSync(file, 'utf8')) as { total: number }).total;
      const may = allowed.sheets[name] ?? 0;
      if (have > may) over.push(`${name}: ${have} colour literals, ${may} allowed. Use the theme's names (docs/THEMES.md), or run "node scripts/theme-audit.mjs literals ${name}" to see them.`);
    }
    expect(over).toEqual([]);
  });

  it('lists only sheets that exist, each with the count it really has (lower the number when literals go)', () => {
    const real = new Map((sheets() as string[]).map((f) => [rel(f), (literalCount(fs.readFileSync(f, 'utf8')) as { total: number }).total]));
    const stale = Object.entries(allowed.sheets).filter(([name, n]) => real.get(name) === undefined || real.get(name)! < n).map(([name, n]) => `${name}: listed ${n}, has ${real.get(name) ?? 'no such sheet'}`);
    expect(stale).toEqual([]);
  });
});
