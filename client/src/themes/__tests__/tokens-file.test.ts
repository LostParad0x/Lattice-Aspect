import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { builtinTheme, compileTheme } from '@shared/themes';

const styles = path.resolve(__dirname, '../../styles');
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

describe('the default theme tokens', () => {
  it('are the built-in Signal theme, as the compiler gives it (regenerate theme-tokens.css when this fails)', () => {
    const css = strip(fs.readFileSync(path.join(styles, 'theme-tokens.css'), 'utf8'));
    const inFile = Object.fromEntries([...css.matchAll(/^\s*(--th-[a-z0-9-]+):\s*(.+);\s*$/gm)].map((m) => [m[1]!, m[2]!]));
    const compiled = compileTheme(builtinTheme('signal')!.appearance).vars;
    const expected = `:root {\n${Object.entries(compiled).map(([k, v]) => `  ${k}: ${v};`).join('\n')}\n}`;
    expect(inFile, `theme-tokens.css should hold:\n${expected}`).toEqual(compiled);
  });

  it('are defined nowhere else: only the token file and a theme host give a --th-* property its value', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, name.name);
        if (name.isDirectory()) { if (name.name !== '__tests__') walk(file); continue; }
        if (!name.name.endsWith('.css') || name.name === 'theme-tokens.css') continue;
        const text = strip(fs.readFileSync(file, 'utf8'));
        for (const m of text.matchAll(/(?:^|[;{\s])(--th-[a-z0-9-]+)\s*:/g)) offenders.push(`${path.relative(styles, file)}: ${m[1]}`);
      }
    };
    walk(path.resolve(styles, '..'));
    expect(offenders).toEqual([]);
  });

  it('are every --th-* name a stylesheet asks for', () => {
    const known = new Set(Object.keys(compileTheme(builtinTheme('signal')!.appearance).vars));
    const unknown = new Set<string>();
    const walk = (dir: string) => {
      for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, name.name);
        if (name.isDirectory()) { if (name.name !== '__tests__') walk(file); continue; }
        if (!name.name.endsWith('.css')) continue;
        for (const m of strip(fs.readFileSync(file, 'utf8')).matchAll(/var\(\s*(--th-[a-z0-9-]+)/g)) if (!known.has(m[1]!)) unknown.add(`${path.relative(styles, file)}: ${m[1]}`);
      }
    };
    walk(path.resolve(styles, '..'));
    expect([...unknown]).toEqual([]);
  });
});
