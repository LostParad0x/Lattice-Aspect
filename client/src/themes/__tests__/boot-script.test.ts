import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { builtinRevision, builtinTheme, compileTheme } from '@shared/themes';
import { checkBootCache } from '../boot';

const script = fs.readFileSync(path.resolve(__dirname, '../../../public/theme-boot.js'), 'utf8');
const paper = compileTheme(builtinTheme('paper')!.appearance);
const cache = (over: Record<string, unknown> = {}) => ({ v: 1, schema: 1, kind: paper.kind, motif: paper.motif, material: paper.material, vars: paper.vars, ref: { themeId: 'paper', revision: builtinRevision(builtinTheme('paper')!) }, source: 'app', reduced: false, ...over });

/** Runs the head script as a page would, with a root that records what was put on it. */
function run(kept: unknown, search = '', session: Record<string, string> = {}) {
  const props = new Map<string, string>(), attrs = new Map<string, string>();
  const style = { colorScheme: '', setProperty: (k: string, v: string) => void props.set(k, v) };
  vm.runInNewContext(script, {
    URLSearchParams,
    location: { search },
    localStorage: { getItem: (k: string) => (k === 'aos.theme.boot' && kept !== undefined ? (typeof kept === 'string' ? kept : JSON.stringify(kept)) : null) },
    sessionStorage: { getItem: (k: string) => session[k] ?? null },
    document: { documentElement: { style, setAttribute: (k: string, v: string) => void attrs.set(k, v) } },
  });
  return { props, attrs, style };
}

describe('the head script that paints the saved theme first', () => {
  it('puts the kept appearance on the root before anything else runs', () => {
    const { props, attrs, style } = run(cache());
    expect(props.get('--th-surface-stage')).toBe(paper.vars['--th-surface-stage']);
    expect(props.size).toBe(Object.keys(paper.vars).length);
    expect(attrs.get('data-theme')).toBe('light');
    expect(attrs.get('data-identity')).toBe('none');
    expect(style.colorScheme).toBe('light');
  });

  it('refuses exactly what the app’s own boot refuses, and then leaves the page as the stylesheets have it', () => {
    const bad = [
      cache({ vars: { ...paper.vars, '--th-surface-stage': 'url(https://x.example/a.png)' } }),
      cache({ vars: { ...paper.vars, '--th-x': '#000; } body { display: none' } }),
      cache({ vars: { ...paper.vars, background: '#000' } }),
      cache({ schema: 2 }),
      cache({ motif: 'fireworks' }),
      cache({ kind: 'sepia' }),
      cache({ vars: { '--th-a': '#fff' } }),
      '{not json',
    ];
    for (const kept of bad) {
      expect(run(kept).props.size, JSON.stringify(kept).slice(0, 60)).toBe(0);
      if (typeof kept !== 'string') expect(checkBootCache(kept)).toBeNull();
    }
    expect(checkBootCache(cache())).not.toBeNull();
    expect(run(undefined).props.size).toBe(0);
  });

  it('stands aside for the safe appearance and for an address that names a look', () => {
    expect(run(cache(), '?theme=safe').props.size).toBe(0);
    expect(run(cache(), '', { 'aos.theme.safe': '1' }).props.size).toBe(0);
    expect(run(cache(), '?theme=saved', { 'aos.theme.safe': '1' }).props.size).toBeGreaterThan(0);
    expect(run(cache(), '?identity=ember').props.size).toBe(0);
    expect(run(cache(), '?identity=off').props.size).toBe(0);
  });

  it('holds no address and asks for nothing', () => {
    expect(/https?:|fetch\(|XMLHttpRequest|import\(|eval\(|Function\(/.test(script.replace(/\/\*[\s\S]*?\*\//g, ''))).toBe(false);
  });
});
