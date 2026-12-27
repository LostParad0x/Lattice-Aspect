import { BUILTIN_THEMES, TOKENS, canonicalJson, checkAppearance, resolveTheme, themeFindings, tokenProblem, tokenSpec, type RenderPrefs, type ThemeAppearance, type ThemeGradient, type ThemeKind, type Motif, type ThemeRef, type ThemeValue, type TokenGroup } from '@shared/themes';
import type { ScopeInput } from '../api';

/**
 * The editor's draft (Theme Studio, 2026-11-20): what is being edited, apart from any saved theme and from any
 * assignment. Everything here is a pure function of the draft: an edit changes the draft and nothing else, undo and redo
 * move within it, and a reset restores that part to the base the draft was started from. Nothing in this file talks to
 * the service or touches a document.
 */
export interface DraftBase {
  /** The saved theme the draft started from, when it started from one. */
  ref?: ThemeRef;
  /** That theme's save counter then, for the conflict check when saving over it. */
  rev?: number;
  name: string;
  description: string;
  builtin: boolean;
  appearance: ThemeAppearance;
}
export interface Draft {
  base: DraftBase;
  name: string;
  description: string;
  appearance: ThemeAppearance;
  undo: ThemeAppearance[];
  redo: ThemeAppearance[];
  /** While a slider is dragged (or a colour is picked) its edits are one step: this names that gesture. */
  gesture?: string;
}
const HISTORY = 100;

export const newDraft = (base: DraftBase): Draft => ({ base, name: base.builtin ? `${base.name} copy` : base.name, description: base.description, appearance: base.appearance, undo: [], redo: [] });

/** One change to the appearance. Edits of the same gesture replace each other in the history: a drag is one undo step. */
export function edit(d: Draft, next: ThemeAppearance, gesture?: string): Draft {
  if (next === d.appearance) return d;
  if (gesture && d.gesture === gesture && d.undo.length) return { ...d, appearance: next, redo: [] };
  return { ...d, appearance: next, undo: [...d.undo, d.appearance].slice(-HISTORY), redo: [], gesture };
}
/** The pointer was released, the picker closed: the next edit is a new step even on the same control. */
export const endGesture = (d: Draft): Draft => (d.gesture ? { ...d, gesture: undefined } : d);

// Presets pin their original button colours. Let an accent edit derive the untouched fills,
// including on a saved copy of a preset. Keep any colour the person has customised.
const buttonKeys = ['accent.fill', 'accent.fillHi', 'accent.fillLo'];
const hasPresetButtons = (d: Draft) => BUILTIN_THEMES.some((theme) =>
  buttonKeys.every((k) => theme.appearance.values[k] === d.base.appearance.values[k]));

/** Sets one token. A value the token cannot take leaves the draft as it was (the control keeps showing what was typed). */
export function setValue(d: Draft, key: string, value: ThemeValue, gesture?: string): Draft {
  const spec = tokenSpec(key);
  if (!spec || tokenProblem(spec, value)) return d;
  if (d.appearance.values[key] === value) return d;
  const values = { ...d.appearance.values, [key]: value };
  if (key === 'accent.base' && hasPresetButtons(d)) {
    for (const k of buttonKeys) if (values[k] === d.base.appearance.values[k]) delete values[k];
  }
  return edit(d, { ...d.appearance, values }, gesture);
}

const without = (values: Record<string, ThemeValue>, keys: readonly string[]) => {
  const next = { ...values };
  for (const key of keys) delete next[key];
  return next;
};
const restore = (d: Draft, keys: readonly string[]): Draft => {
  const next = without(d.appearance.values, keys);
  for (const key of keys) if (d.base.appearance.values[key] !== undefined) next[key] = d.base.appearance.values[key]!;
  return canonicalJson(next) === canonicalJson(d.appearance.values) ? d : edit(d, { ...d.appearance, values: next });
};
/** Puts a token back to what the base had: its value there, or derived again if the base did not set it. */
export const resetValue = (d: Draft, key: string): Draft => restore(d,
  key === 'accent.base' && hasPresetButtons(d) ? [key, ...buttonKeys.filter((k) => d.appearance.values[k] === undefined)] : [key]);
export const resetGroup = (d: Draft, group: TokenGroup): Draft => restore(d, TOKENS.filter((t) => t.group === group).map((t) => t.key));
/** Makes a token derived again whatever the base had (the accent's ink follows the accent once more). */
export const clearValue = (d: Draft, key: string): Draft => (d.appearance.values[key] === undefined ? d : edit(d, { ...d.appearance, values: without(d.appearance.values, [key]) }));

export const setMotif = (d: Draft, motif: Motif): Draft => (d.appearance.motif === motif ? d : edit(d, { ...d.appearance, motif }));
export const setGradient = (d: Draft, gradient: ThemeGradient | undefined, gesture?: string): Draft => {
  const { gradient: _old, ...rest } = d.appearance;
  return edit(d, gradient ? { ...rest, gradient } : rest, gesture);
};

/** What carries over when a theme changes between dark and light: its accent, shape, faces and material choices. */
const KEPT_ACROSS_KINDS = (key: string) => key === 'accent.base' || key.startsWith('shape.') || key.startsWith('type.') || key.startsWith('control.');
/**
 * Dark to light or back. The colours a theme set for one kind are wrong for the other (a black panel under dark ink), so
 * they are let go and derived again for the new kind; the accent, corners, faces and control strengths stay. One step,
 * so undo brings the whole palette back.
 */
export function setKind(d: Draft, kind: ThemeKind): Draft {
  if (d.appearance.kind === kind) return d;
  const values = Object.fromEntries(Object.entries(d.appearance.values).filter(([key]) => KEPT_ACROSS_KINDS(key)));
  const { gradient: _gone, ...rest } = d.appearance;
  return edit(d, { ...rest, kind, values });
}

export function undo(d: Draft): Draft {
  const last = d.undo[d.undo.length - 1];
  return last ? { ...d, appearance: last, undo: d.undo.slice(0, -1), redo: [...d.redo, d.appearance], gesture: undefined } : d;
}
export function redo(d: Draft): Draft {
  const next = d.redo[d.redo.length - 1];
  return next ? { ...d, appearance: next, redo: d.redo.slice(0, -1), undo: [...d.undo, d.appearance], gesture: undefined } : d;
}

/** Whether the draft differs from what it started from, in look or in name. */
export const isDirty = (d: Draft): boolean => canonicalJson(d.appearance) !== canonicalJson(d.base.appearance) || (!d.base.builtin && (d.name !== d.base.name || d.description !== d.base.description));

export interface TokenState {
  value: ThemeValue;
  /** Set by the theme itself; otherwise worked out from its other values. */
  set: boolean;
  /** Differs from the base the draft started from. */
  changed: boolean;
}
/** Every token as the editor shows it: its value now, whether the theme sets it, and whether the draft changed it. */
export function tokenStates(d: Draft): Record<string, TokenState> {
  const now = resolveTheme(d.appearance), was = resolveTheme(d.base.appearance);
  const out: Record<string, TokenState> = {};
  for (const t of TOKENS) out[t.key] = { value: now.values[t.key]!, set: now.explicit.has(t.key), changed: now.values[t.key] !== was.values[t.key] };
  return out;
}

/**
 * The colour a readability repair offers for one token: one that reads on every surface that token is checked on, not
 * only the one finding that was pressed. Muted text repaired for the panel alone failed on a raised card and in a menu
 * the moment it was used (walkthrough, 2026-11-21). Each round moves the colour as far as the next failing surface needs
 * (all of a theme's surfaces lie the same way from its text, so this settles in a round or two); null when no colour
 * passes them all, and the editor then offers the single finding's own repair.
 */
export function repairFor(appearance: ThemeAppearance, token: string, prefs: RenderPrefs = {}): string | null {
  let next = appearance;
  for (let round = 0; round < 6; round++) {
    const failing = themeFindings(next, prefs).filter((f) => f.token === token && !f.pass);
    if (!failing.length) return round === 0 ? null : String(next.values[token]);
    const repair = failing[0]!.repair;
    if (!repair || next.values[token] === repair) return null;
    next = { ...next, values: { ...next.values, [token]: repair } };
  }
  return null;
}

/* ------------------------------------------------------------------ recovery: kept locally, offered, never applied */

export const DRAFT_KEY = 'aos.theme.draft';
export interface KeptDraft { v: 1; at: string; base: DraftBase; name: string; description: string; appearance: ThemeAppearance; target?: ScopeInput }
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Keeps the draft for after a crash or a closed panel. False when the browser would not keep it: say so, never pretend. */
export function keepDraft(store: Store | null | undefined, d: Draft | null, target?: ScopeInput, now = new Date()): boolean {
  try {
    if (!store) return false;
    if (!d || !isDirty(d)) { store.removeItem(DRAFT_KEY); return true; }
    const kept: KeptDraft = { v: 1, at: now.toISOString(), base: d.base, name: d.name, description: d.description, appearance: d.appearance, ...(target ? { target } : {}) };
    store.setItem(DRAFT_KEY, JSON.stringify(kept));
    return true;
  } catch {
    return false;
  }
}

/** A kept draft, checked like any theme data from disk. It is only ever opened in the editor: nothing applies it. */
export function readKeptDraft(store: Store | null | undefined): KeptDraft | null {
  try {
    const text = store?.getItem(DRAFT_KEY);
    if (!text) return null;
    const raw = JSON.parse(text) as Partial<KeptDraft>;
    const appearance = checkAppearance(raw.appearance), base = checkAppearance(raw.base?.appearance);
    if (raw.v !== 1 || !appearance.ok || !base.ok || typeof raw.name !== 'string' || typeof raw.base?.name !== 'string') return null;
    const b = raw.base;
    return {
      v: 1, at: typeof raw.at === 'string' ? raw.at : '', name: raw.name.slice(0, 80), description: typeof raw.description === 'string' ? raw.description.slice(0, 400) : '', appearance: appearance.value,
      base: { name: b.name.slice(0, 80), description: typeof b.description === 'string' ? b.description : '', builtin: b.builtin === true, appearance: base.value, ...(b.ref && typeof b.ref.themeId === 'string' && typeof b.ref.revision === 'string' ? { ref: { themeId: b.ref.themeId, revision: b.ref.revision } } : {}), ...(typeof b.rev === 'number' ? { rev: b.rev } : {}) },
      ...(raw.target && typeof raw.target === 'object' && ['app', 'workspace', 'client'].includes((raw.target as ScopeInput).scope) ? { target: raw.target as ScopeInput } : {}),
    };
  } catch {
    return null;
  }
}

export const draftFromKept = (k: KeptDraft): Draft => ({ base: k.base, name: k.name, description: k.description, appearance: k.appearance, undo: [], redo: [] });
