import { contrast, mix, type CompiledTheme, type Rgba } from '@shared/themes';

/**
 * The graph core's colours from its window's theme (Theme Studio, 2026-11-20). On a dark theme the graph keeps the
 * space it was designed as (its navy stage, cool frame and additive glow, the look the owner approved); on a light theme it
 * draws on the theme's stage, its frame in the theme's ink, faint and accent tones, and every colour it shows (the
 * clusters' among them, which are category identity) made dark enough to read there, for display only.
 */
export interface GraphPalette {
  kind: 'dark' | 'light';
  /** #rrggbb, each. */
  stage: string;
  ink: string;
  accent: string;
  muted: string;
  line: string;
}

const hexOr = (v: string | undefined, fallback: string) => (v && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fallback);

export function graphPaletteOf(theme: Pick<CompiledTheme, 'kind' | 'vars'>): GraphPalette {
  const v = theme.vars;
  const light = theme.kind === 'light';
  return {
    kind: light ? 'light' : 'dark',
    stage: hexOr(v['--th-surface-stage'], light ? '#e7e4de' : '#07050a'),
    ink: hexOr(v['--th-text-primary'], light ? '#1c1a22' : '#f7f5fb'),
    accent: hexOr(v['--th-accent-base'], light ? '#6535c9' : '#a970ff'),
    muted: hexOr(v['--th-text-faint'], light ? '#686472' : '#908a9e'),
    line: hexOr(v['--th-text-muted'], light ? '#56525f' : '#b1abbe'),
  };
}

export const samePalette = (a: GraphPalette | undefined, b: GraphPalette) => !!a && a.kind === b.kind && a.stage === b.stage && a.ink === b.ink && a.accent === b.accent && a.muted === b.muted && a.line === b.line;

const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };
/** The contrast a mark keeps against the stage: a non-text mark's 3:1. */
export const MARK_CONTRAST = 3;

/**
 * A colour (sRGB, 0..1 each) made dark enough to show on a light stage (sRGB, 0..1): moved toward black in small steps
 * until it reaches 3:1, or as far as twelve steps take it. A colour that already reads is returned as it is.
 */
export function readableOn(stage: readonly [number, number, number], color: readonly [number, number, number]): [number, number, number] {
  const s: Rgba = { r: stage[0] * 255, g: stage[1] * 255, b: stage[2] * 255, a: 1 };
  let c: Rgba = { r: Math.min(1, Math.max(0, color[0])) * 255, g: Math.min(1, Math.max(0, color[1])) * 255, b: Math.min(1, Math.max(0, color[2])) * 255, a: 1 };
  for (let i = 0; i < 12 && contrast(c, s) < MARK_CONTRAST; i++) c = mix(c, BLACK, 0.14);
  return [c.r / 255, c.g / 255, c.b / 255];
}

/**
 * For a material drawn with "darken" blending on a light stage (dst × (1 − src)): the colour to give it so that, over the
 * stage, it lands on `color` (both linear, 0..1). 0 leaves the stage as it is; 1 takes it to black.
 */
export function darkenFactor(stageLinear: readonly [number, number, number], colorLinear: readonly [number, number, number]): [number, number, number] {
  return [0, 1, 2].map((i) => {
    const s = stageLinear[i]!;
    return s <= 0 ? 0 : Math.min(1, Math.max(0, 1 - colorLinear[i]! / s));
  }) as [number, number, number];
}
