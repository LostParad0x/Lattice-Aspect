import { describe, expect, it } from 'vitest';
import { builtinTheme, compileTheme, contrast } from '@shared/themes';
import { CLOUD_COLORS } from './cloud';
import { MARK_CONTRAST, darkenFactor, graphPaletteOf, readableOn } from './graphPalette';

const srgb = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255];
const rgba = ([r, g, b]: readonly number[]) => ({ r: r! * 255, g: g! * 255, b: b! * 255, a: 1 });
const hexOf = (c: string | number) => (typeof c === 'number' ? `#${c.toString(16).padStart(6, '0')}` : c);

describe("the graph core's colours on a light theme (Theme Studio, 2026-11-20)", () => {
  it('takes the stage and tones from the theme, and knows a light one', () => {
    const paper = compileTheme(builtinTheme('paper')!.appearance);
    const p = graphPaletteOf(paper);
    expect(p).toMatchObject({ kind: 'light', stage: paper.vars['--th-surface-stage'], accent: paper.vars['--th-accent-base'], ink: paper.vars['--th-text-primary'] });
    expect(graphPaletteOf(compileTheme(builtinTheme('signal')!.appearance)).kind).toBe('dark');
  });

  it('shows every cluster colour at 3:1 on the light stage, darkening only the ones that need it, in the same order', () => {
    const stage = srgb(graphPaletteOf(compileTheme(builtinTheme('paper')!.appearance)).stage);
    const shown = CLOUD_COLORS.map((c) => readableOn(stage, srgb(hexOf(c))));
    expect(shown).toHaveLength(CLOUD_COLORS.length);
    shown.forEach((c, i) => {
      expect(contrast(rgba(c), rgba(stage)), `cluster ${i}`).toBeGreaterThanOrEqual(MARK_CONTRAST);
      // never lighter than its own colour: a hue is only taken darker
      const own = srgb(hexOf(CLOUD_COLORS[i]!));
      c.forEach((v, j) => expect(v).toBeLessThanOrEqual(own[j]! + 1e-9));
    });
    // a colour that already reads is left exactly as it is
    expect(readableOn(stage, [0.1, 0.1, 0.12])).toEqual([0.1, 0.1, 0.12]);
  });

  it('chooses a darken factor that lands on the colour over the stage (dst × (1 − src))', () => {
    const stage: [number, number, number] = [0.8, 0.78, 0.74];
    const color: [number, number, number] = [0.2, 0.4, 0.1];
    const k = darkenFactor(stage, color);
    stage.forEach((s, i) => expect(s * (1 - k[i]!)).toBeCloseTo(color[i]!, 6));
    // a colour brighter than the stage in a channel cannot be reached by darkening: that channel is left alone
    expect(darkenFactor(stage, [0.9, 0.1, 0.1])[0]).toBe(0);
  });
});
