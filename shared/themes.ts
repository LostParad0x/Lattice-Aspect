/**
 * Themes (Theme Studio, 2026-11-20). the owner: "have a new feature for you to start working on ... for the Theme builder
 * we've talked about". One pipeline for every surface: a theme is data only (this file's schema), and `compileTheme` is
 * the one pure function that turns it into what a document needs: the canonical `--th-*` custom properties, the values
 * the non-CSS renderers take (terminal, editor, the desktop shell's window colours) and readability findings.
 *
 * Shape of the data:
 * - a theme's appearance is `{ schema, kind, motif, values, gradient? }`. `values` holds only what the author set; every
 *   token absent from it is derived from the others (`TOKENS[n].d`), so "explicit until reset" is a property of the
 *   data: changing the accent moves a derived accent ink, and never one that was set by hand.
 * - built-ins are immutable and addressed by content (`builtinRevision`): a changed built-in is a new revision id, and
 *   a custom theme made from one copies its values (no chain between themes).
 * - assignments name a theme AND a saved revision, per scope; `resolveBinding` is the precedence
 *   (this client, then the workspace, then the application default, then Signal).
 *
 * No CSS text, selector, url() or font file ever comes from a theme: colours are hex literals, numbers are bounded,
 * fonts are ids of faces the app already ships (`FONTS`). Nothing here reads the DOM, the disk or the network.
 */

export const THEME_SCHEMA = 1;
export const THEME_FILE_FORMAT = 'agentic-theme';
export const THEME_FILE_EXT = '.agentic-theme.json';
/** An import larger than this is refused before it is parsed. */
export const THEME_FILE_MAX_BYTES = 256 * 1024;
export const THEME_LIMITS = { name: 80, description: 400, author: 80, gradientStops: 4, themes: 200, revisionsKept: 20, ops: 64 } as const;

export type ThemeKind = 'dark' | 'light';
export const MOTIFS = ['signal', 'constellation', 'ember', 'none'] as const;
export type Motif = (typeof MOTIFS)[number];

/** The faces a theme may name: the three the app ships and two system fallbacks. Choosing one fetches nothing. */
export const FONTS = {
  inter: { label: 'Inter', mono: false, stack: "'Inter Variable', 'Inter', 'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif" },
  outfit: { label: 'Outfit', mono: false, stack: "'Outfit Variable', 'Outfit', 'Inter Variable', 'Segoe UI Variable Display', 'Segoe UI', system-ui, sans-serif" },
  'jetbrains-mono': { label: 'JetBrains Mono', mono: true, stack: "'JetBrains Mono Variable', 'JetBrains Mono', 'Cascadia Mono', Consolas, ui-monospace, monospace" },
  'system-ui': { label: 'System interface', mono: false, stack: "'Segoe UI Variable Text', 'Segoe UI', system-ui, -apple-system, sans-serif" },
  'system-mono': { label: 'System monospace', mono: true, stack: "'Cascadia Mono', 'Cascadia Code', Consolas, ui-monospace, monospace" },
} as const;
export type FontId = keyof typeof FONTS;
const FONT_IDS = Object.keys(FONTS) as FontId[];

export type ThemeValue = string | number;
export type ThemeValues = Record<string, ThemeValue>;
export interface ThemeGradient {
  /** Degrees, 0 to 360. */
  angle: number;
  /** How much of it shows over the stage colour, 0 to 100. */
  strength: number;
  stops: Array<{ color: string; at: number }>;
}
export interface ThemeAppearance {
  schema: number;
  kind: ThemeKind;
  motif: Motif;
  values: ThemeValues;
  gradient?: ThemeGradient;
}

/* ------------------------------------------------------------------ colour */

export interface Rgba { r: number; g: number; b: number; a: number }
const HEX_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

export function parseColor(value: unknown): Rgba | null {
  if (typeof value !== 'string' || !HEX_RE.test(value)) return null;
  let h = value.slice(1);
  if (h.length <= 4) h = [...h].map((ch) => ch + ch).join('');
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? Math.round((n(6) / 255) * 1000) / 1000 : 1 };
}
const two = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
export function toHex(c: Rgba): string {
  return `#${two(c.r)}${two(c.g)}${two(c.b)}${c.a < 1 ? two(c.a * 255) : ''}`;
}
const col = (v: ThemeValue | undefined): Rgba => parseColor(v) ?? BLACK;
export const mix = (a: Rgba, b: Rgba, t: number): Rgba => ({ r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t, a: a.a + (b.a - a.a) * t });
export const withAlpha = (c: Rgba, a: number): Rgba => ({ ...c, a: Math.max(0, Math.min(1, a)) });
/** `fg` drawn over an opaque `bg`. */
export const over = (fg: Rgba, bg: Rgba): Rgba => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
const lin = (v: number) => {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
export const luminance = (c: Rgba): number => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
/** WCAG contrast of two opaque colours, 1 to 21. Composite anything translucent first (`over`). */
export function contrast(a: Rgba, b: Rgba): number {
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
export const triplet = (c: Rgba): string => `${Math.round(c.r)} ${Math.round(c.g)} ${Math.round(c.b)}`;
/** The nearest colour to `fg` (moved toward black or white) that reaches `need` on `bg`; null when neither end does. */
export function repairContrast(fg: Rgba, bg: Rgba, need: number): Rgba | null {
  const solid = over(fg, bg);
  if (contrast(solid, bg) >= need) return solid;
  const ends = luminance(bg) > 0.4 ? [BLACK, WHITE] : [WHITE, BLACK];
  for (const end of ends) {
    if (contrast(end, bg) < need) continue;
    let lo = 0, hi = 1;
    for (let i = 0; i < 14; i++) {
      const t = (lo + hi) / 2;
      if (contrast(mix(solid, end, t), bg) >= need) hi = t;
      else lo = t;
    }
    return mix(solid, end, hi);
  }
  return null;
}

/* ------------------------------------------------------------------ the tokens */

export const TOKEN_GROUPS = [
  { id: 'surfaces', label: 'Surfaces' },
  { id: 'accent', label: 'Accent and controls' },
  { id: 'material', label: 'Material and depth' },
  { id: 'shape', label: 'Shape' },
  { id: 'type', label: 'Typography' },
  { id: 'status', label: 'Status and data' },
  { id: 'code', label: 'Code' },
  { id: 'terminal', label: 'Terminal' },
] as const;
export type TokenGroup = (typeof TOKEN_GROUPS)[number]['id'];

interface Ctx { kind: ThemeKind; dark: boolean; c: (key: string) => Rgba; n: (key: string) => number; s: (key: string) => string }
export interface TokenSpec {
  key: string;
  group: TokenGroup;
  label: string;
  type: 'color' | 'number' | 'choice';
  /** A colour that may carry alpha (a veil, a wash). Others are stored opaque. */
  alpha?: boolean;
  min?: number;
  max?: number;
  step?: number;
  unit?: 'px' | '%' | '';
  choices?: readonly string[];
  /** Shown only under Advanced. */
  advanced?: boolean;
  hint?: string;
  /** The value when the theme does not set it. */
  d: (x: Ctx) => ThemeValue;
}

const T: TokenSpec[] = [];
const color = (key: string, group: TokenGroup, label: string, d: (x: Ctx) => Rgba | string, o: Partial<TokenSpec> = {}) => {
  T.push({ key, group, label, type: 'color', ...o, d: (x) => { const v = d(x); return typeof v === 'string' ? v : toHex(o.alpha ? v : { ...v, a: 1 }); } });
};
const num = (key: string, group: TokenGroup, label: string, min: number, max: number, step: number, unit: TokenSpec['unit'], d: (x: Ctx) => number, o: Partial<TokenSpec> = {}) => {
  T.push({ key, group, label, type: 'number', min, max, step, unit, ...o, d });
};
const choice = (key: string, group: TokenGroup, label: string, choices: readonly string[], d: (x: Ctx) => string, o: Partial<TokenSpec> = {}) => {
  T.push({ key, group, label, type: 'choice', choices, ...o, d });
};
const k = <V,>(dark: V, light: V) => (x: Ctx): V => (x.dark ? dark : light);
/** The veil a surface is lifted or edged with: white on a dark theme, the ink on a light one. */
const veil = (x: Ctx) => (x.dark ? WHITE : x.c('text.primary'));
const panelSolid = (x: Ctx) => over(x.c('surface.panel'), x.c('surface.stage'));
/** A derived text tone, moved only as far as it must be to read on the panel (4.5:1). A tone set by hand is never moved. */
const readable = (c: Rgba, x: Ctx) => repairContrast(c, panelSolid(x), 4.6) ?? c;
const edgeK = (x: Ctx) => (x.n('material.edge') / 50) * (x.dark ? 1 : 1.5);

/* surfaces and text */
color('surface.stage', 'surfaces', 'App background', k('#07050a', '#e9e7e2'), { hint: 'Behind every panel.' });
color('surface.nav', 'surfaces', 'Navigation and bars', (x) => mix(x.c('surface.stage'), x.c('surface.panel'), 0.6));
color('surface.panel', 'surfaces', 'Panel', k('#15121c', '#fbfaf7'));
color('surface.raised', 'surfaces', 'Raised card', (x) => (x.dark ? withAlpha(WHITE, 0.05) : withAlpha(WHITE, 0.72)), { alpha: true });
color('surface.raisedHi', 'surfaces', 'Raised card, hovered', (x) => (x.dark ? withAlpha(WHITE, 0.085) : withAlpha(WHITE, 0.94)), { alpha: true, advanced: true });
color('surface.well', 'surfaces', 'Field and code well', (x) => (x.dark ? withAlpha(BLACK, 0.32) : withAlpha(x.c('text.primary'), 0.05)), { alpha: true });
color('surface.overlay', 'surfaces', 'Menus and dialogs', (x) => mix(x.c('surface.panel'), WHITE, x.dark ? 0.03 : 0.6));
color('text.primary', 'surfaces', 'Text', k('#f7f5fb', '#1c1a22'));
color('text.secondary', 'surfaces', 'Secondary text', (x) => readable(mix(x.c('text.primary'), panelSolid(x), 0.13), x));
color('text.muted', 'surfaces', 'Muted text', (x) => readable(mix(x.c('text.primary'), panelSolid(x), x.dark ? 0.33 : 0.3), x));
color('text.faint', 'surfaces', 'Faint text', (x) => readable(mix(x.c('text.primary'), panelSolid(x), x.dark ? 0.46 : 0.4), x), { advanced: true });
color('border.subtle', 'surfaces', 'Subtle border', (x) => withAlpha(veil(x), 0.09 * edgeK(x)), { alpha: true });
color('border.strong', 'surfaces', 'Strong border', (x) => withAlpha(veil(x), 0.15 * edgeK(x)), { alpha: true });
color('border.hair', 'surfaces', 'Hairline', (x) => withAlpha(veil(x), 0.06 * edgeK(x)), { alpha: true, advanced: true });
color('border.edge', 'surfaces', 'Panel edge', (x) => withAlpha(veil(x), 0.075 * edgeK(x)), { alpha: true, advanced: true });
color('border.edgeTop', 'surfaces', 'Panel edge, lit top', (x) => withAlpha(veil(x), (x.dark ? 0.16 : 0.1) * edgeK(x)), { alpha: true, advanced: true });

/* accent and controls */
color('accent.base', 'accent', 'Accent', k('#a970ff', '#6d3fd4'));
color('accent.alt', 'accent', 'Accent, second tone', (x) => mix(x.c('accent.base'), x.dark ? WHITE : BLACK, x.dark ? 0.2 : 0.12), { advanced: true });
color('accent.hi', 'accent', 'Accent, light tone', (x) => mix(x.c('accent.base'), x.dark ? WHITE : BLACK, x.dark ? 0.5 : 0.3), { advanced: true });
color('accent.lo', 'accent', 'Accent, deep tone', (x) => mix(x.c('accent.base'), x.dark ? BLACK : WHITE, x.dark ? 0.55 : 0.62), { advanced: true });
color('accent.fill', 'accent', 'Primary button', (x) => (x.dark ? mix(x.c('accent.base'), WHITE, 0.3) : x.c('accent.base')));
color('accent.fillHi', 'accent', 'Primary button, top light', (x) => mix(x.c('accent.fill'), WHITE, x.dark ? 0.54 : 0.16), { advanced: true });
color('accent.fillLo', 'accent', 'Primary button, base', (x) => (x.dark ? mix(x.c('accent.fill'), x.c('accent.base'), 0.85) : mix(x.c('accent.fill'), BLACK, 0.12)), { advanced: true });
color('accent.ink', 'accent', 'Text on the primary button', (x) => {
  const fill = x.c('accent.fill'), deep = mix(x.c('accent.base'), BLACK, 0.86);
  return contrast(deep, fill) >= contrast(WHITE, fill) ? deep : WHITE;
});
color('accent.onBase', 'accent', 'Text on the accent colour', (x) => {
  // a tile, a bubble or a badge filled with the accent itself (not the lighter button fill): whichever ink reads on it
  const base = x.c('accent.base'), deep = mix(base, BLACK, 0.86);
  return contrast(deep, base) >= contrast(WHITE, base) ? deep : WHITE;
}, { advanced: true });
color('accent.link', 'accent', 'Link', (x) => (x.dark ? x.c('accent.hi') : mix(x.c('accent.base'), BLACK, 0.22)));
color('accent.focus', 'accent', 'Focus ring', (x) => (x.dark ? x.c('accent.hi') : x.c('accent.base')));
num('control.hover', 'accent', 'Hover strength', 0, 30, 1, '%', k(7, 6), { advanced: true, hint: 'How much a quiet control lifts under the pointer.' });
num('control.selected', 'accent', 'Selected wash', 4, 40, 1, '%', k(14, 12), { advanced: true, hint: 'How much accent a selected row carries.' });
num('control.disabled', 'accent', 'Disabled opacity', 30, 70, 1, '%', k(45, 50), { advanced: true });

/* material and depth */
choice('material.mode', 'material', 'Material', ['glass', 'solid'], k('glass', 'solid'));
num('material.panelOpacity', 'material', 'Panel opacity', 60, 100, 1, '%', k(72, 100));
num('material.overlayOpacity', 'material', 'Menu and dialog opacity', 80, 100, 1, '%', k(86, 100));
num('material.blur', 'material', 'Blur', 0, 36, 1, 'px', k(28, 0));
num('material.shadow', 'material', 'Shadow strength', 0, 100, 1, '%', k(60, 35));
num('material.glow', 'material', 'Glow strength', 0, 100, 1, '%', k(50, 20));
num('material.edge', 'material', 'Edge strength', 0, 100, 1, '%', k(50, 55));

/* shape */
num('shape.panel', 'shape', 'Panel corners', 0, 24, 1, 'px', () => 14);
num('shape.card', 'shape', 'Card corners', 0, 20, 1, 'px', () => 12);
num('shape.control', 'shape', 'Control corners', 0, 16, 1, 'px', () => 9);
num('shape.tag', 'shape', 'Tag corners', 0, 12, 1, 'px', () => 6);
num('shape.spacing', 'shape', 'Spacing', 85, 115, 1, '%', () => 100, { hint: 'Gaps between panels and inside cards. Hit areas keep their size.' });

/* typography */
choice('type.ui', 'type', 'Interface', FONT_IDS, () => 'inter');
choice('type.heading', 'type', 'Headings and figures', FONT_IDS, () => 'outfit');
choice('type.mono', 'type', 'Code and data', FONT_IDS.filter((f) => FONTS[f].mono), () => 'jetbrains-mono');
choice('type.uiWeight', 'type', 'Interface weight', ['400', '500'], () => '400');
choice('type.headingWeight', 'type', 'Heading weight', ['500', '600', '700'], () => '600');

/* status and data: a colour never carries the meaning alone, each has its word, icon or shape where it is used */
color('status.ok', 'status', 'Success', k('#38d27e', '#1a7f4b'));
color('status.warn', 'status', 'Warning', k('#f5a623', '#96590a'));
color('status.danger', 'status', 'Danger', k('#f0506e', '#c0362c'));
color('status.info', 'status', 'Information', k('#b8bec8', '#4a5563'));
color('status.neutral', 'status', 'Neutral', (x) => x.c('text.muted'), { advanced: true });
color('diff.added', 'status', 'Added', (x) => x.c('status.ok'), { advanced: true });
color('diff.removed', 'status', 'Removed', (x) => x.c('status.danger'), { advanced: true });
color('diff.changed', 'status', 'Changed', (x) => x.c('status.warn'), { advanced: true });
const SERIES_DARK = ['', '#4fb3d9', '#e2b866', '#7fcf95', '#e48fb8', '#6ea8d8', '#ff9a4e', '#9aa3b2'];
const SERIES_LIGHT = ['', '#0e7490', '#96590a', '#15803d', '#be185d', '#1d4ed8', '#c2410c', '#475569'];
export const SERIES_COUNT = 8;
for (let i = 0; i < SERIES_COUNT; i++) color(`series.${i + 1}`, 'status', `Chart series ${i + 1}`, (x) => (i === 0 ? x.c('accent.base') : (x.dark ? SERIES_DARK : SERIES_LIGHT)[i]!), { advanced: i > 0 });

/* code */
const SYNTAX: Array<[string, string, string, string]> = [
  ['keyword', 'Keyword', '#cf98e3', '#7c3aed'], ['string', 'String', '#e6ac78', '#a3510f'], ['number', 'Number', '#ebb46d', '#96590a'],
  ['comment', 'Comment', '#7c808a', '#6b7280'], ['type', 'Type', '#6fd0c1', '#0f766e'], ['function', 'Function', '#e9cb8d', '#8a5a00'],
  ['property', 'Property', '#d3d6db', '#374151'], ['definition', 'Definition', '#e8e9ec', '#111827'], ['heading', 'Heading', '#f3f1ec', '#111827'],
  ['invalid', 'Invalid', '#e46b63', '#c0362c'],
];
for (const [key, label, dark, light] of SYNTAX) color(`syntax.${key}`, 'code', label, k(dark, light), { advanced: key !== 'keyword' && key !== 'string' && key !== 'comment' });
color('code.background', 'code', 'Editor background', (x) => over(x.c('surface.well'), panelSolid(x)));
color('code.foreground', 'code', 'Editor text', (x) => x.c('text.secondary'));

/* terminal */
color('terminal.background', 'terminal', 'Background', (x) => x.c('code.background'));
color('terminal.foreground', 'terminal', 'Text', (x) => x.c('text.secondary'));
color('terminal.cursor', 'terminal', 'Cursor', (x) => x.c('accent.hi'));
color('terminal.selection', 'terminal', 'Selection', (x) => withAlpha(x.c('accent.base'), 0.3), { alpha: true });
const ANSI_NAMES = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];
const ANSI_DARK = ['#1a1c21', '#e46b63', '#7fcf95', '#e2b866', '#6ea8d8', '#c49be6', '#6cc4c4', '#c9ccd2', '#646b75', '#ff7a8f', '#a8dc95', '#ffc070', '#8cc0ee', '#d9b6f5', '#8ad8d8', '#f1f2f4'];
const ANSI_LIGHT = ['#1f2328', '#c0362c', '#1a7f4b', '#8a6100', '#1f5fbf', '#7c3aed', '#0f766e', '#6b7280', '#57606a', '#d1493f', '#23915a', '#9a6f00', '#2f6fd0', '#8b53ea', '#168a7e', '#3d444d'];
for (let i = 0; i < 16; i++) color(`terminal.ansi.${i}`, 'terminal', `${i >= 8 ? 'Bright ' : ''}${ANSI_NAMES[i % 8]!.toLowerCase()}`.replace(/^./, (ch) => ch.toUpperCase()), k(ANSI_DARK[i]!, ANSI_LIGHT[i]!), { advanced: true });

export const TOKENS: readonly TokenSpec[] = T;
const BY_KEY = new Map(T.map((t) => [t.key, t]));
export const tokenSpec = (key: string): TokenSpec | undefined => BY_KEY.get(key);

/* ------------------------------------------------------------------ validating */

const SAFE_KEY = /^[a-z][A-Za-z0-9.]{0,48}$/;
/** Why a value cannot be this token's, or null when it can. */
export function tokenProblem(spec: TokenSpec, value: unknown): string | null {
  if (spec.type === 'color') {
    const c = parseColor(value);
    if (!c) return `${spec.label}: a colour is written as #rrggbb${spec.alpha ? ' or #rrggbbaa' : ''}.`;
    if (!spec.alpha && c.a < 1) return `${spec.label}: this colour cannot be see-through.`;
    return null;
  }
  if (spec.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return `${spec.label}: a number is needed.`;
    if (value < spec.min! || value > spec.max!) return `${spec.label}: between ${spec.min} and ${spec.max}${spec.unit ?? ''}.`;
    return null;
  }
  return typeof value === 'string' && spec.choices!.includes(value) ? null : `${spec.label}: one of ${spec.choices!.join(', ')}.`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const onlyKeys = (o: Record<string, unknown>, allowed: readonly string[], where: string, errors: string[]) => {
  for (const key of Object.keys(o)) if (!allowed.includes(key)) errors.push(`${where}: "${key.slice(0, 40)}" is not part of a theme.`);
};
const cleanText = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s ? s.slice(0, max) : undefined;
};

export type Checked<V> = { ok: true; value: V } | { ok: false; errors: string[] };

/**
 * A theme's appearance from untrusted data (a file, a request body, the store after a crash). Strict: an unknown key, a
 * value out of range or a schema this build does not know is an error, never dropped in silence, so a theme is not
 * applied as something other than what its author made.
 */
export function checkAppearance(raw: unknown): Checked<ThemeAppearance> {
  const errors: string[] = [];
  if (!isRecord(raw)) return { ok: false, errors: ['A theme is an object.'] };
  onlyKeys(raw, ['schema', 'kind', 'motif', 'values', 'gradient'], 'Theme', errors);
  if (typeof raw.schema !== 'number' || !Number.isInteger(raw.schema) || raw.schema < 1) errors.push('The theme does not say which version of the format it uses.');
  else if (raw.schema > THEME_SCHEMA) return { ok: false, errors: [`This theme was made by a newer Lattice Aspect (theme format ${raw.schema}, and this version reads up to ${THEME_SCHEMA}). Update the app to use it.`] };
  if (raw.kind !== 'dark' && raw.kind !== 'light') errors.push('A theme is dark or light.');
  if (typeof raw.motif !== 'string' || !(MOTIFS as readonly string[]).includes(raw.motif)) errors.push(`The motif is one of ${MOTIFS.join(', ')}.`);
  const values: ThemeValues = {};
  if (!isRecord(raw.values)) errors.push('The theme has no values.');
  else {
    for (const [key, v] of Object.entries(raw.values)) {
      const spec = SAFE_KEY.test(key) ? BY_KEY.get(key) : undefined;
      if (!spec) { errors.push(`"${key.slice(0, 40)}" is not something a theme can set.`); continue; }
      const problem = tokenProblem(spec, v);
      if (problem) errors.push(problem);
      else values[key] = spec.type === 'color' ? toHex(col(v as string)) : (v as ThemeValue);
    }
  }
  let gradient: ThemeGradient | undefined;
  if (raw.gradient !== undefined) {
    const g = raw.gradient;
    if (!isRecord(g)) errors.push('The gradient is an object.');
    else {
      onlyKeys(g, ['angle', 'strength', 'stops'], 'Gradient', errors);
      const okNum = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
      if (!okNum(g.angle, 0, 360)) errors.push('Gradient: the angle is between 0 and 360.');
      if (!okNum(g.strength, 0, 100)) errors.push('Gradient: the strength is between 0 and 100.');
      if (!Array.isArray(g.stops) || g.stops.length < 2 || g.stops.length > THEME_LIMITS.gradientStops) errors.push(`Gradient: two to ${THEME_LIMITS.gradientStops} colour stops.`);
      else {
        const stops: ThemeGradient['stops'] = [];
        for (const s of g.stops) {
          if (!isRecord(s) || !parseColor(s.color) || !okNum(s.at, 0, 100)) { errors.push('Gradient: each stop is a colour and a place between 0 and 100.'); continue; }
          onlyKeys(s, ['color', 'at'], 'Gradient stop', errors);
          stops.push({ color: toHex(col(s.color as string)), at: s.at });
        }
        if (!errors.length) gradient = { angle: g.angle as number, strength: g.strength as number, stops: stops.sort((a, b) => a.at - b.at) };
      }
    }
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 12) };
  return { ok: true, value: { schema: THEME_SCHEMA, kind: raw.kind as ThemeKind, motif: raw.motif as Motif, values, ...(gradient ? { gradient } : {}) } };
}

/* ------------------------------------------------------------------ resolving */

export interface ResolvedTheme {
  appearance: ThemeAppearance;
  /** Every token's value, set or derived. */
  values: ThemeValues;
  /** The keys the theme set itself. */
  explicit: ReadonlySet<string>;
}

/** Every token of a theme: what it set, and the rest derived. Never throws on a valid appearance. */
export function resolveTheme(appearance: ThemeAppearance): ResolvedTheme {
  const set = appearance.values;
  const done = new Map<string, ThemeValue>();
  const busy = new Set<string>();
  const get = (key: string): ThemeValue => {
    const have = done.get(key);
    if (have !== undefined) return have;
    const spec = BY_KEY.get(key);
    if (!spec) throw new Error(`Unknown theme token ${key}`);
    let v = set[key];
    if (v === undefined || tokenProblem(spec, v)) {
      if (busy.has(key)) throw new Error(`Theme token ${key} depends on itself`);
      busy.add(key);
      v = spec.d(x);
      busy.delete(key);
    }
    done.set(key, v);
    return v;
  };
  const x: Ctx = { kind: appearance.kind, dark: appearance.kind === 'dark', c: (key) => col(get(key)), n: (key) => Number(get(key)), s: (key) => String(get(key)) };
  const values: ThemeValues = {};
  for (const t of T) values[t.key] = get(t.key);
  return { appearance, values, explicit: new Set(Object.keys(set).filter((key) => BY_KEY.has(key))) };
}

/* ------------------------------------------------------------------ compiling */

export interface RenderPrefs {
  /** The owner's Reduce transparency choice (or the system's): materials become opaque and nothing is blurred. */
  reduceTransparency?: boolean;
}
export interface TerminalColors { background: string; foreground: string; cursor: string; cursorAccent: string; selectionBackground: string; ansi: string[] }
export interface EditorColors {
  dark: boolean;
  background: string; foreground: string; caret: string; selection: string; gutter: string; activeLine: string; match: string; matchLine: string;
  panel: string; field: string; fieldText: string; border: string; tooltip: string; faint: string;
  syntax: Record<string, string>;
}
export interface CompiledTheme {
  kind: ThemeKind;
  motif: Motif;
  material: 'glass' | 'solid';
  /** The custom properties a document's root takes. Every colour token has a `-rgb` twin ("r g b") for alpha use. */
  vars: Record<string, string>;
  terminal: TerminalColors;
  editor: EditorColors;
  /** What the desktop shell paints before and around the page: all opaque. */
  native: { background: string; titleBar: string; symbol: string };
  resolved: ResolvedTheme;
}

export const cssName = (key: string): string => `--th-${key.replace(/\./g, '-').replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)}`;
const round = (n: number, places = 3) => Math.round(n * 10 ** places) / 10 ** places;
const cssColor = (c: Rgba): string => (c.a < 1 ? `rgb(${triplet(c)} / ${round(c.a)})` : toHex(c));

export function compileTheme(appearance: ThemeAppearance, prefs: RenderPrefs = {}): CompiledTheme {
  const resolved = resolveTheme(appearance);
  const v = resolved.values;
  const c = (key: string) => col(v[key]);
  const n = (key: string) => Number(v[key]);
  const dark = appearance.kind === 'dark';
  const solid = v['material.mode'] === 'solid' || !!prefs.reduceTransparency;
  const stage = c('surface.stage');
  const panelA = solid ? 1 : n('material.panelOpacity') / 100;
  const overlayA = solid ? 1 : n('material.overlayOpacity') / 100;
  const panel = over(withAlpha(c('surface.panel'), panelA), stage);
  const vars: Record<string, string> = {};
  for (const t of T) {
    const name = cssName(t.key);
    if (t.type === 'color') {
      // an opaque material has no see-through surfaces left: a veil is flattened onto the panel it sits on
      const flat = solid && t.key.startsWith('surface.') && c(t.key).a < 1 ? over(c(t.key), panel) : c(t.key);
      vars[name] = cssColor(flat);
      vars[`${name}-rgb`] = triplet(flat);
    } else if (t.type === 'number') vars[name] = t.unit === 'px' ? `${n(t.key)}px` : String(round(n(t.key) / (t.unit === '%' ? 100 : 1)));
  }
  const ink = c('text.primary');
  vars['--th-scheme'] = appearance.kind;
  vars['--th-veil-rgb'] = triplet(dark ? WHITE : ink);
  // a sheen is light falling on a surface (a lit top edge, a gloss): white in both kinds, and faint by nature on a light one
  vars['--th-sheen-rgb'] = '255 255 255';
  // the page behind the stage (seen at the window's edge and before the scene paints): a dark theme's is deeper still
  vars['--th-stage-deep'] = toHex(dark ? mix(stage, BLACK, 0.45) : stage);
  vars['--th-shade-rgb'] = triplet(dark ? BLACK : mix(ink, BLACK, 0.4));
  vars['--th-shade-k'] = String(round((n('material.shadow') / 60) * (dark ? 1 : 0.3)));
  vars['--th-glow-k'] = String(round(n('material.glow') / 50));
  // the same surfaces flattened, for what must be opaque whatever the material: sticky headers, the editor, the terminal
  const overlaySolid = over(withAlpha(c('surface.overlay'), overlayA), stage);
  const solids: Record<string, Rgba> = {
    panel, overlay: overlaySolid, raised: over(c('surface.raised'), panel), 'raised-hi': over(c('surface.raisedHi'), panel), well: over(c('surface.well'), panel),
    nav: over(withAlpha(c('surface.nav'), 1), stage),
  };
  for (const [name, value] of Object.entries(solids)) {
    vars[`--th-solid-${name}`] = toHex(value);
    vars[`--th-solid-${name}-rgb`] = triplet(value);
  }
  vars['--th-panel-a'] = String(round(panelA));
  vars['--th-overlay-a'] = String(round(overlayA));
  vars['--th-blur'] = solid ? '0px' : `${n('material.blur')}px`;
  vars['--th-blur-overlay'] = solid ? '0px' : `${Math.round(n('material.blur') * 1.2)}px`;
  vars['--th-space-k'] = String(round(n('shape.spacing') / 100));
  vars['--th-font-ui'] = FONTS[v['type.ui'] as FontId].stack;
  vars['--th-font-heading'] = FONTS[v['type.heading'] as FontId].stack;
  vars['--th-font-mono'] = FONTS[v['type.mono'] as FontId].stack;
  vars['--th-weight-ui'] = String(v['type.uiWeight']);
  vars['--th-weight-heading'] = String(v['type.headingWeight']);
  const g = appearance.gradient;
  vars['--th-stage-image'] = g && g.strength > 0
    ? `linear-gradient(${round(g.angle, 1)}deg, ${g.stops.map((s) => `${cssColor(withAlpha(col(s.color), col(s.color).a * (g.strength / 100)))} ${round(s.at, 1)}%`).join(', ')})`
    : 'none';

  const codeBg = c('code.background');
  const hex = (key: string) => toHex(c(key));
  const terminal: TerminalColors = {
    background: hex('terminal.background'), foreground: hex('terminal.foreground'), cursor: hex('terminal.cursor'), cursorAccent: hex('terminal.background'),
    selectionBackground: cssColor(c('terminal.selection')), ansi: Array.from({ length: 16 }, (_, i) => hex(`terminal.ansi.${i}`)),
  };
  const veilC = dark ? WHITE : ink;
  const editor: EditorColors = {
    dark, background: toHex(codeBg), foreground: hex('code.foreground'), caret: hex('accent.hi'), selection: cssColor(withAlpha(c('accent.base'), dark ? 0.26 : 0.2)),
    gutter: toHex(mix(c('text.faint'), codeBg, 0.25)), activeLine: cssColor(withAlpha(veilC, 0.035)), match: cssColor(withAlpha(c('accent.base'), 0.2)), matchLine: cssColor(withAlpha(c('accent.base'), 0.4)),
    panel: toHex(over(c('surface.raised'), panel)), field: toHex(codeBg), fieldText: hex('text.primary'), border: cssColor(c('border.subtle')), tooltip: toHex(over(withAlpha(c('surface.overlay'), 1), stage)), faint: hex('text.faint'),
    syntax: Object.fromEntries(SYNTAX.map(([key]) => [key, hex(`syntax.${key}`)])),
  };
  return {
    kind: appearance.kind, motif: appearance.motif, material: solid ? 'solid' : 'glass', vars, terminal, editor,
    native: { background: toHex(stage), titleBar: toHex(over(withAlpha(c('surface.nav'), 1), stage)), symbol: toHex(over(c('text.secondary'), stage)) },
    resolved,
  };
}

/* ------------------------------------------------------------------ readability */

export interface Finding {
  id: string;
  /** What is hard to read, in plain words. */
  label: string;
  /** The token whose colour is the text or mark, and the surface token it sits on. */
  token: string;
  on: string;
  ratio: number;
  need: number;
  pass: boolean;
  /** True where the surface is glass over a scene: the check uses the stage colour behind it and cannot see the scene. */
  approximate: boolean;
  /** A value for `token` that passes, when one exists. Offered, never applied by itself. */
  repair?: string;
}

/**
 * Text and control pairs on the surfaces they are actually drawn on, composited first (a see-through panel is flattened
 * over the stage, a veil over that panel). 4.5:1 for text, 3:1 for marks, focus and boundaries a control is known by.
 */
export function themeFindings(appearance: ThemeAppearance, prefs: RenderPrefs = {}): Finding[] {
  const { values: v } = resolveTheme(appearance);
  const c = (key: string) => col(v[key]);
  const solid = v['material.mode'] === 'solid' || !!prefs.reduceTransparency;
  const stage = c('surface.stage');
  const glass = !solid && Number(v['material.panelOpacity']) < 100;
  const panel = over(withAlpha(c('surface.panel'), solid ? 1 : Number(v['material.panelOpacity']) / 100), stage);
  const overlay = over(withAlpha(c('surface.overlay'), solid ? 1 : Number(v['material.overlayOpacity']) / 100), stage);
  const surfaces: Record<string, Rgba> = {
    'surface.panel': panel, 'surface.raised': over(c('surface.raised'), panel), 'surface.well': over(c('surface.well'), panel), 'surface.overlay': overlay,
    'surface.nav': over(c('surface.nav'), stage), 'surface.stage': stage, 'accent.base': c('accent.base'), 'accent.fill': c('accent.fill'), 'accent.fillLo': c('accent.fillLo'), 'accent.fillHi': c('accent.fillHi'),
    'code.background': c('code.background'), 'terminal.background': c('terminal.background'),
  };
  const out: Finding[] = [];
  const check = (label: string, token: string, on: string, need: number) => {
    const bg = surfaces[on]!;
    const fg = over(c(token), bg);
    const ratio = round(contrast(fg, bg), 2);
    const pass = ratio >= need;
    const fixed = pass ? null : repairContrast(c(token), bg, need);
    out.push({ id: `${token} on ${on}`, label, token, on, ratio, need, pass, approximate: glass && !on.startsWith('accent.') && !on.startsWith('code.') && !on.startsWith('terminal.'), ...(fixed ? { repair: toHex(fixed) } : {}) });
  };
  for (const on of ['surface.panel', 'surface.raised', 'surface.overlay', 'surface.nav'] as const) {
    const where = { 'surface.panel': 'a panel', 'surface.raised': 'a raised card', 'surface.overlay': 'a menu or dialog', 'surface.nav': 'the navigation' }[on];
    check(`Text on ${where}`, 'text.primary', on, 4.5);
    check(`Secondary text on ${where}`, 'text.secondary', on, 4.5);
    check(`Muted text on ${where}`, 'text.muted', on, 4.5);
  }
  check('Faint text on a panel', 'text.faint', 'surface.panel', 4.5);
  check('Text in a field', 'text.primary', 'surface.well', 4.5);
  check('Muted text in a field', 'text.muted', 'surface.well', 4.5);
  for (const fill of ['accent.fillHi', 'accent.fill', 'accent.fillLo']) check('Text on the primary button', 'accent.ink', fill, 4.5);
  check('Text on the accent colour', 'accent.onBase', 'accent.base', 4.5);
  check('Links on a panel', 'accent.link', 'surface.panel', 4.5);
  check('The focus ring on a panel', 'accent.focus', 'surface.panel', 3);
  check('The accent as a mark on a panel', 'accent.base', 'surface.panel', 3);
  for (const [key, label] of [['status.ok', 'Success'], ['status.warn', 'Warning'], ['status.danger', 'Danger'], ['status.info', 'Information']] as const) check(`${label} on a panel`, key, 'surface.panel', 4.5);
  for (let i = 1; i <= SERIES_COUNT; i++) check(`Chart series ${i} on a panel`, `series.${i}`, 'surface.panel', 3);
  check('Editor text', 'code.foreground', 'code.background', 4.5);
  for (const [key, label] of SYNTAX) check(`Code: ${label.toLowerCase()}`, `syntax.${key}`, 'code.background', key === 'comment' ? 3 : 4.5);
  check('Terminal text', 'terminal.foreground', 'terminal.background', 4.5);
  check('The terminal cursor', 'terminal.cursor', 'terminal.background', 3);
  for (let i = 1; i < 16; i++) if (i !== 8) check(`Terminal ${T.find((t) => t.key === `terminal.ansi.${i}`)!.label.toLowerCase()}`, `terminal.ansi.${i}`, 'terminal.background', 3);
  return out;
}

/* ------------------------------------------------------------------ built-ins */

/** FNV-1a over the canonical JSON, twice with different seeds: 16 hex characters, the same in Node and a browser. */
export function contentHash(value: unknown): string {
  const text = canonicalJson(value);
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x5bd1e995) ^ (h2 >>> 13);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}
/** JSON with every object's keys in order, so the same theme is the same text everywhere. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value as object).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

export interface BuiltinTheme { id: string; name: string; description: string; appearance: ThemeAppearance }
const builtin = (id: string, name: string, description: string, kind: ThemeKind, motif: Motif, values: ThemeValues): BuiltinTheme => ({ id, name, description, appearance: { schema: THEME_SCHEMA, kind, motif, values } });

/**
 * The five that ship. Signal is today's look, value for value where the stylesheets had one (ide-depth.css, the depth
 * pass); Constellation and Ember keep the palettes ide-identity.css gave them; Paper and Contrast are new.
 */
export const BUILTIN_THEMES: readonly BuiltinTheme[] = [
  builtin('signal', 'Signal', 'Violet phosphor on black glass. The default.', 'dark', 'signal', {
    'surface.stage': '#07050a', 'surface.nav': '#0d0b12', 'surface.panel': '#15121c', 'surface.overlay': '#18151f',
    'text.primary': '#f7f5fb', 'text.secondary': '#ddd9e6', 'text.muted': '#b1abbe', 'text.faint': '#908a9e',
    'accent.base': '#a970ff', 'accent.alt': '#bb8cff', 'accent.hi': '#d4b8ff', 'accent.lo': '#48288c',
    'accent.fill': '#c0a2ff', 'accent.fillHi': '#e2d4ff', 'accent.fillLo': '#a57dff', 'accent.ink': '#170b36',
  }),
  builtin('constellation', 'Constellation', 'Starlight on smoked glass, with the crew drawn as a network.', 'dark', 'constellation', {
    'surface.stage': '#040404', 'surface.nav': '#0b0b0c', 'surface.panel': '#141416', 'surface.overlay': '#19191c',
    'text.primary': '#f6f4ee', 'text.secondary': '#dcd9d0', 'text.muted': '#b0ada4', 'text.faint': '#8f8c84',
    'accent.base': '#f0e4c8', 'accent.alt': '#f6edd8', 'accent.hi': '#fff8e8', 'accent.lo': '#9c927a',
    'accent.fill': '#f0e4c8', 'accent.fillHi': '#fff8e8', 'accent.fillLo': '#e0d2b0', 'accent.ink': '#1c170b',
    'type.heading': 'outfit',
  }),
  builtin('ember', 'Ember', 'Copper running to ember on brushed dark metal.', 'dark', 'ember', {
    'surface.stage': '#070707', 'surface.nav': '#0e0d0c', 'surface.panel': '#171514', 'surface.overlay': '#1c1a18',
    'text.primary': '#f8f4f0', 'text.secondary': '#e2dbd4', 'text.muted': '#b8aea5', 'text.faint': '#978d85',
    'accent.base': '#e4622a', 'accent.alt': '#f28046', 'accent.hi': '#ffaa74', 'accent.lo': '#8c3818',
    'accent.fill': '#f28046', 'accent.fillHi': '#ffaa74', 'accent.fillLo': '#e4622a', 'accent.ink': '#1f0a02',
    'type.mono': 'system-mono',
  }),
  builtin('paper', 'Paper', 'A light theme: warm paper, dark ink, a deeper violet.', 'light', 'none', {
    'surface.stage': '#e7e4de', 'surface.nav': '#efede8', 'surface.panel': '#faf9f6', 'surface.overlay': '#ffffff',
    'text.primary': '#1c1a22', 'text.secondary': '#34313d', 'text.muted': '#56525f', 'text.faint': '#686472',
    'accent.base': '#6535c9', 'accent.fill': '#6535c9', 'accent.ink': '#ffffff',
    'material.mode': 'solid', 'material.panelOpacity': 100, 'material.overlayOpacity': 100, 'material.blur': 0, 'material.shadow': 35, 'material.glow': 15, 'material.edge': 60,
  }),
  builtin('contrast', 'Contrast', 'Opaque and dark, with strong edges and the least decoration.', 'dark', 'none', {
    'surface.stage': '#000000', 'surface.nav': '#08080a', 'surface.panel': '#0d0d10', 'surface.overlay': '#141418',
    'surface.raised': '#1b1b20', 'surface.raisedHi': '#26262d', 'surface.well': '#000000',
    'text.primary': '#ffffff', 'text.secondary': '#eeeef3', 'text.muted': '#cfcfd8', 'text.faint': '#b9b9c4',
    'border.subtle': '#ffffff38', 'border.strong': '#ffffff7a', 'border.hair': '#ffffff29', 'border.edge': '#ffffff47', 'border.edgeTop': '#ffffff5c',
    'accent.base': '#c0a2ff', 'accent.fill': '#d4bfff', 'accent.ink': '#0d0420',
    'material.mode': 'solid', 'material.panelOpacity': 100, 'material.overlayOpacity': 100, 'material.blur': 0, 'material.shadow': 30, 'material.glow': 0, 'material.edge': 100,
  }),
];
export const DEFAULT_THEME_ID = 'signal';
export const DEFAULT_LIGHT_THEME_ID = 'paper';
export const builtinTheme = (id: string): BuiltinTheme | undefined => BUILTIN_THEMES.find((b) => b.id === id);
/** A built-in's revision is its content: change a value and the id changes, and saved references keep the old one. */
export const builtinRevision = (b: BuiltinTheme): string => `b-${contentHash(b.appearance)}`;
export const isBuiltinId = (id: string): boolean => BUILTIN_THEMES.some((b) => b.id === id);

/* ------------------------------------------------------------------ the library and assignments */

export const THEMES_STORE_VERSION = 1;
export const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const REVISION_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export interface ThemeRef { themeId: string; revision: string }
export interface ThemeRevision {
  id: string;
  createdAt: string;
  appearance: ThemeAppearance;
  /** The saved revision this one was made from, for the editor's diff and resets. Never read to render. */
  base?: ThemeRef;
}
export interface ThemeRecord {
  id: string;
  name: string;
  description?: string;
  author?: string;
  origin: 'builtin' | 'custom';
  favorite?: boolean;
  /** The newest saved revision. */
  current: string;
  /** Raised by every save of this theme: a save names the one it read. */
  rev: number;
  revisions: Record<string, ThemeRevision>;
  createdAt: string;
  updatedAt: string;
}
export type ThemeBinding = { mode: 'fixed'; ref: ThemeRef } | { mode: 'system'; dark: ThemeRef; light: ThemeRef };
export interface ThemeAssignments {
  /** Raised by every change to any assignment. */
  rev: number;
  app?: ThemeBinding;
  workspaces: Record<string, ThemeBinding>;
  /** By client profile: `desktop`, `tab`, `door:<device>`. */
  clients: Record<string, ThemeBinding>;
}
export type ThemeScope = { scope: 'app' } | { scope: 'workspace'; workspaceId: string } | { scope: 'client' };
export type ThemeSource = 'client' | 'workspace' | 'app' | 'builtin';

export interface ThemesPayload {
  schemaVersion: number;
  /** Built-ins first, then the owner's, each with the revisions still kept. */
  themes: ThemeRecord[];
  assignments: ThemeAssignments;
  /** The profile this request was made as, derived by the service. */
  profile: string;
  readOnly?: boolean;
  /** Said once after the store fell back from an unreadable file. */
  recovery?: string;
}

export interface ResolvedBinding {
  ref: ThemeRef;
  source: ThemeSource;
  /** The binding that won, when one did. */
  binding?: ThemeBinding;
  /** Saved choices a higher one is hiding, nearest first. */
  masked: ThemeSource[];
  followsSystem: boolean;
}

const refOf = (b: ThemeBinding, prefersDark: boolean): ThemeRef => (b.mode === 'fixed' ? b.ref : prefersDark ? b.dark : b.light);

/**
 * Which saved theme a document shows: this client's own choice, else its workspace's, else the application default,
 * else Signal. A temporary preview is laid over the answer by the document's theme host and is never part of it.
 */
export function resolveBinding(a: ThemeAssignments | null | undefined, at: { profile?: string; workspaceId?: string | null; prefersDark: boolean }): ResolvedBinding {
  const found: Array<{ source: ThemeSource; binding: ThemeBinding }> = [];
  const client = at.profile ? a?.clients?.[at.profile] : undefined;
  if (client) found.push({ source: 'client', binding: client });
  const ws = at.workspaceId ? a?.workspaces?.[at.workspaceId] : undefined;
  if (ws) found.push({ source: 'workspace', binding: ws });
  if (a?.app) found.push({ source: 'app', binding: a.app });
  const top = found[0];
  if (!top) return { ref: { themeId: DEFAULT_THEME_ID, revision: builtinRevision(builtinTheme(DEFAULT_THEME_ID)!) }, source: 'builtin', masked: [], followsSystem: false };
  return { ref: refOf(top.binding, at.prefersDark), source: top.source, binding: top.binding, masked: found.slice(1).map((f) => f.source), followsSystem: top.binding.mode === 'system' };
}

/** The appearance a reference names, from the library; null when the theme or that revision is gone. */
export function appearanceOf(themes: readonly ThemeRecord[], ref: ThemeRef): ThemeAppearance | null {
  return themes.find((t) => t.id === ref.themeId)?.revisions[ref.revision]?.appearance ?? null;
}

/** The built-ins as library records, each holding its one current revision. */
export function builtinRecords(): ThemeRecord[] {
  return BUILTIN_THEMES.map((b) => {
    const id = builtinRevision(b);
    return { id: b.id, name: b.name, description: b.description, origin: 'builtin' as const, current: id, rev: 0, revisions: { [id]: { id, createdAt: '2026-11-20T00:00:00.000Z', appearance: b.appearance } }, createdAt: '2026-11-20T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z' };
  });
}

/** Every place a theme revision (or any revision of the theme, with no `revision`) is assigned. */
export function usesOf(a: ThemeAssignments, themeId: string, revision?: string): Array<ThemeScope & { profile?: string }> {
  const hit = (b: ThemeBinding | undefined) => !!b && (b.mode === 'fixed' ? [b.ref] : [b.dark, b.light]).some((r) => r.themeId === themeId && (!revision || r.revision === revision));
  const out: Array<ThemeScope & { profile?: string }> = [];
  if (hit(a.app)) out.push({ scope: 'app' });
  for (const [workspaceId, b] of Object.entries(a.workspaces)) if (hit(b)) out.push({ scope: 'workspace', workspaceId });
  for (const [profile, b] of Object.entries(a.clients)) if (hit(b)) out.push({ scope: 'client', profile });
  return out;
}

/* ------------------------------------------------------------------ the theme file */

export interface ThemeFile {
  format: typeof THEME_FILE_FORMAT;
  version: number;
  name: string;
  description?: string;
  author?: string;
  theme: ThemeAppearance;
}

/**
 * One saved revision as a file: the authored appearance and its name, nothing else. No workspace, device, path,
 * assignment or accessibility preference is in it, so the same theme exports to the same bytes from any client.
 */
export function exportThemeFile(record: Pick<ThemeRecord, 'name' | 'description' | 'author'>, appearance: ThemeAppearance): string {
  const values: ThemeValues = {};
  for (const key of Object.keys(appearance.values).sort()) if (BY_KEY.has(key)) values[key] = appearance.values[key]!;
  const file: ThemeFile = {
    format: THEME_FILE_FORMAT, version: THEME_SCHEMA, name: record.name,
    ...(record.description ? { description: record.description } : {}), ...(record.author ? { author: record.author } : {}),
    theme: { schema: THEME_SCHEMA, kind: appearance.kind, motif: appearance.motif, values, ...(appearance.gradient ? { gradient: appearance.gradient } : {}) },
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** A theme file's text, checked before anything is made from it. The name and author are a description, not a claim. */
export function parseThemeFile(text: string): Checked<ThemeFile> {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, errors: ['The file is empty.'] };
  if (text.length > THEME_FILE_MAX_BYTES) return { ok: false, errors: [`A theme file is at most ${THEME_FILE_MAX_BYTES / 1024} KB.`] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, errors: ['The file is not a theme: it is not valid JSON.'] };
  }
  if (!isRecord(raw) || raw.format !== THEME_FILE_FORMAT) return { ok: false, errors: ['The file is not a Lattice Aspect theme.'] };
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return { ok: false, errors: ['The theme file does not say which version of the format it uses.'] };
  if (raw.version > THEME_SCHEMA) return { ok: false, errors: [`This theme was made by a newer Lattice Aspect (theme format ${raw.version}, and this version reads up to ${THEME_SCHEMA}). Update the app to import it.`] };
  const errors: string[] = [];
  onlyKeys(raw, ['format', 'version', 'name', 'description', 'author', 'theme'], 'Theme file', errors);
  const name = cleanText(raw.name, THEME_LIMITS.name);
  if (!name) errors.push('The theme has no name.');
  const checked = checkAppearance(raw.theme);
  if (!checked.ok) errors.push(...checked.errors);
  if (errors.length || !checked.ok) return { ok: false, errors: errors.slice(0, 12) };
  const description = cleanText(raw.description, THEME_LIMITS.description), author = cleanText(raw.author, THEME_LIMITS.author);
  return { ok: true, value: { format: THEME_FILE_FORMAT, version: THEME_SCHEMA, name: name!, ...(description ? { description } : {}), ...(author ? { author } : {}), theme: checked.value } };
}

export const cleanThemeName = (v: unknown): string | undefined => cleanText(v, THEME_LIMITS.name);
export const cleanThemeText = cleanText;
