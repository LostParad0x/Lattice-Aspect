import { BUILTIN_THEMES, DEFAULT_THEME_ID, THEME_SCHEMA, builtinRevision, builtinTheme, checkAppearance, compileTheme, type CompiledTheme, type Motif, type ThemeAppearance, type ThemeKind, type ThemeRef, type ThemeSource } from '@shared/themes';

/**
 * The theme a page shows before anything has loaded (Theme Studio, 2026-11-20). The stylesheets hold Signal, so a page
 * with no saved choice paints correctly with no script at all; this file is for the page whose saved theme is another
 * one, which would otherwise flash Signal's black before the service answered. `bootTheme` runs before React (main.tsx,
 * touch/main.tsx): it applies the last committed appearance this browser showed, kept in localStorage as plain custom
 * properties, checked again on the way in. The theme host (runtime.ts) then reconciles it with the service.
 *
 * It also holds the ways back that do not depend on a theme being readable: `?theme=safe` (and the same held for the
 * tab's session) shows Signal whatever is saved and changes nothing, and `?identity=off` is the older diagnostic look.
 */
export const BOOT_KEY = 'aos.theme.boot';
export const SAFE_KEY = 'aos.theme.safe';
/** The old per-browser identity choice (workspaces/identity.ts). Read once to migrate, then left where it is. */
export const LEGACY_IDENTITY_KEY = 'aos.identity';

export interface AppliedTheme { kind: ThemeKind; motif: Motif; material: 'glass' | 'solid'; vars: Record<string, string>; native?: CompiledTheme['native'] }
export interface BootCache extends AppliedTheme {
  v: 1;
  schema: number;
  /** What this was compiled from, so the host can tell a current cache from a stale one without recompiling. */
  ref: ThemeRef;
  source: ThemeSource;
  reduced: boolean;
  /**
   * The committed appearance itself, so the theme host can report what is on screen before the service answers (the
   * terminal, the editor, the canvases and the window colours read the host's view, not the root's properties). Checked
   * again on the way in; a cache without a usable one still paints, and the view then waits for the service.
   */
  appearance?: ThemeAppearance;
}

const NAME_RE = /^--th-[a-z0-9-]{1,60}$/;
const UNSAFE_RE = /[;{}<>\\]|url\(|@import|expression|javascript:/i;
const MOTIF_SET = new Set<string>(['signal', 'constellation', 'ember', 'none']);

/** A cached appearance is data from disk: every name and value is checked again before it reaches the page. */
export function checkBootCache(raw: unknown): BootCache | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<BootCache>;
  if (c.v !== 1 || c.schema !== THEME_SCHEMA || (c.kind !== 'dark' && c.kind !== 'light') || !MOTIF_SET.has(String(c.motif)) || (c.material !== 'glass' && c.material !== 'solid')) return null;
  if (!c.vars || typeof c.vars !== 'object' || !c.ref || typeof c.ref.themeId !== 'string' || typeof c.ref.revision !== 'string') return null;
  const names = Object.keys(c.vars);
  if (names.length < 20 || names.length > 600) return null;
  for (const name of names) {
    const value = (c.vars as Record<string, unknown>)[name];
    if (!NAME_RE.test(name) || typeof value !== 'string' || !value || value.length > 600 || UNSAFE_RE.test(value)) return null;
  }
  const { appearance: rawAppearance, ...rest } = c as BootCache;
  const appearance = rawAppearance === undefined ? undefined : checkAppearance(rawAppearance);
  // the appearance must be a theme's and of the same kind as the painted properties; otherwise only the properties are used
  return appearance?.ok && appearance.value.kind === c.kind ? { ...(rest as BootCache), appearance: appearance.value } : (rest as BootCache);
}

const storageOf = (win: Window, kind: 'localStorage' | 'sessionStorage'): Storage | null => {
  try {
    return win[kind];
  } catch {
    return null;
  }
};

export function readBootCache(win: Window): BootCache | null {
  try {
    const text = storageOf(win, 'localStorage')?.getItem(BOOT_KEY);
    return text ? checkBootCache(JSON.parse(text)) : null;
  } catch {
    return null;
  }
}

/** Keeps the committed appearance for the next start. False when the browser would not keep it (the page still works). */
export function writeBootCache(win: Window, cache: BootCache | null): boolean {
  try {
    const store = storageOf(win, 'localStorage');
    if (!store) return false;
    if (cache) store.setItem(BOOT_KEY, JSON.stringify(cache));
    else store.removeItem(BOOT_KEY);
    return true;
  } catch {
    return false;
  }
}

const applied = new WeakMap<Document, string[]>();

/**
 * Puts an appearance on a document's root: the --th-* properties, the motif (data-identity, which the decoration's
 * stylesheet and canvases read), dark or light (data-theme and color-scheme, so form controls and scrollbars follow) and
 * the material. Only this function writes them, for every kind of document.
 */
export function applyTheme(doc: Document, theme: AppliedTheme): void {
  const root = doc.documentElement;
  const before = applied.get(doc) ?? [];
  const names = Object.keys(theme.vars);
  const keep = new Set(names);
  for (const name of before) if (!keep.has(name)) root.style.removeProperty(name);
  for (const name of names) if (root.style.getPropertyValue(name) !== theme.vars[name]) root.style.setProperty(name, theme.vars[name]!);
  applied.set(doc, names);
  // ?identity=off is the older look for comparison: it has no theme layer, so the motif attribute stays off
  if (root.dataset.themeDiag !== 'off' && root.getAttribute('data-identity') !== theme.motif) root.setAttribute('data-identity', theme.motif);
  if (root.getAttribute('data-theme') !== theme.kind) root.setAttribute('data-theme', theme.kind);
  if (root.getAttribute('data-material') !== theme.material) root.setAttribute('data-material', theme.material);
  root.style.colorScheme = theme.kind;
  const scheme = doc.querySelector('meta[name="color-scheme"]');
  if (scheme && scheme.getAttribute('content') !== theme.kind) scheme.setAttribute('content', theme.kind);
  const tint = doc.querySelector('meta[name="theme-color"]');
  if (tint && theme.native && tint.getAttribute('content') !== theme.native.background) tint.setAttribute('content', theme.native.background);
}

export const builtinRef = (id: string): ThemeRef => ({ themeId: id, revision: builtinRevision(builtinTheme(id) ?? BUILTIN_THEMES[0]!) });
const compiledBuiltin = (id: string): CompiledTheme => compileTheme((builtinTheme(id) ?? BUILTIN_THEMES[0]!).appearance);

export interface BootResult {
  /** The page asked for the safe appearance (?theme=safe, or earlier in this tab): nothing saved is shown. */
  safe: boolean;
  /** A built-in asked for by the address (?identity=ember) for this page only, the way the trial identities were. */
  override?: string;
  /** ?identity=off: the older look with no theme layer. */
  off: boolean;
  /** The old localStorage identity, when it names something other than the default. */
  legacy?: string;
  cache: BootCache | null;
}

/** Before the first paint: the safe appearance, an address override, the cached committed appearance, or Signal. */
export function bootTheme(win: Window): BootResult {
  const doc = win.document;
  const root = doc.documentElement;
  const q = new URLSearchParams(win.location.search);
  const session = storageOf(win, 'sessionStorage');
  const asked = q.get('theme')?.trim().toLowerCase();
  let safe = asked === 'safe';
  try {
    if (asked === 'safe') session?.setItem(SAFE_KEY, '1');
    else if (asked === 'saved') session?.removeItem(SAFE_KEY);
    else safe = session?.getItem(SAFE_KEY) === '1';
  } catch {
    // no session storage: the safe appearance holds for this page
  }
  const identity = q.get('identity')?.trim().toLowerCase();
  const off = identity !== undefined && ['off', 'none', 'default', 'horizon', ''].includes(identity);
  let legacy: string | undefined;
  try {
    const kept = storageOf(win, 'localStorage')?.getItem(LEGACY_IDENTITY_KEY);
    if (kept === 'constellation' || kept === 'ember') legacy = kept;
  } catch {
    // nothing remembered
  }
  if (safe) {
    root.dataset.themeSafe = '';
    applyTheme(doc, compiledBuiltin(DEFAULT_THEME_ID));
    return { safe, off: false, legacy, cache: null };
  }
  if (off) {
    root.dataset.themeDiag = 'off';
    root.removeAttribute('data-identity');
    return { safe, off, legacy, cache: null };
  }
  const override = identity && builtinTheme(identity) ? identity : undefined;
  if (override) {
    applyTheme(doc, compiledBuiltin(override));
    return { safe, override, off, legacy, cache: null };
  }
  const cache = readBootCache(win);
  if (cache) applyTheme(doc, cache);
  // no cache yet: a browser that had picked another identity keeps seeing it until the service has been asked
  else applyTheme(doc, compiledBuiltin(legacy ?? DEFAULT_THEME_ID));
  return { safe, off, legacy, cache };
}

/** Turns the safe appearance on for this tab's session, from a running page (the keyboard's way in). */
export function enterSafe(win: Window): void {
  try {
    storageOf(win, 'sessionStorage')?.setItem(SAFE_KEY, '1');
  } catch {
    // no session storage: it holds for this page
  }
  win.document.documentElement.dataset.themeSafe = '';
}

/** Leaves the safe appearance: the next load shows what is saved. */
export function leaveSafe(win: Window): void {
  try {
    storageOf(win, 'sessionStorage')?.removeItem(SAFE_KEY);
  } catch {
    // nothing kept
  }
  delete win.document.documentElement.dataset.themeSafe;
}
